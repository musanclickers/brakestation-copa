import { auth, sendEmail } from '@brakestation/auth';
import { db } from '@brakestation/db';
import { matches, matchPredictions, phaseSubmissions, auditLog } from '@brakestation/db/schema';
import { isPhase, isMatchOpen, isPhaseLocked, matchLockoutAt, homeName, awayName, PHASE_LABELS } from '@brakestation/db/phases';
import { generatePhaseSeal, generateSeal } from '@brakestation/seal';
import { eq, and } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { comprobanteHtml } from '@/lib/email-templates';
import { isSameOrigin, forbiddenOrigin } from '@/lib/same-origin';

export const dynamic = 'force-dynamic';

const BodySchema = z.object({
  predictions: z
    .array(
      z.object({
        match_id: z.string().uuid(),
        predicted_home_score: z.number().int().min(0).max(20),
        predicted_away_score: z.number().int().min(0).max(20),
      }),
    )
    .min(1)
    .max(8),
});

// Guarda (upsert) pronósticos de una jornada. La jornada entera cierra 15 min
// antes de su primer partido; hasta entonces cualquier partido se puede editar.
// Cada guardado regenera el sello de la jornada.
export async function POST(req: Request, { params }: { params: Promise<{ phase: string }> }) {
  if (!isSameOrigin(req)) return forbiddenOrigin();

  const { phase } = await params;
  if (!isPhase(phase)) return NextResponse.json({ error: 'invalid_phase' }, { status: 400 });

  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const parsed = BodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: 'validation', details: parsed.error.issues }, { status: 400 });
  }
  const { predictions } = parsed.data;

  const phaseMatches = await db.select().from(matches).where(eq(matches.phase, phase));
  const byId = new Map(phaseMatches.map((m) => [m.id, m]));
  const now = new Date();

  if (isPhaseLocked(phaseMatches, now)) {
    await db.insert(auditLog).values({ eventType: 'submit_blocked', userId, payload: { phase, reason: 'phase_locked' } });
    return NextResponse.json(
      { error: 'phase_locked', message: `${PHASE_LABELS[phase]} ya cerró: los pronósticos se cierran 15 minutos antes del primer partido.` },
      { status: 400 },
    );
  }

  for (const p of predictions) {
    const m = byId.get(p.match_id);
    if (!m) {
      return NextResponse.json({ error: 'validation', message: 'Ese partido no es de esta jornada.' }, { status: 400 });
    }
    if (now >= matchLockoutAt(m, phaseMatches)) {
      return NextResponse.json({ error: 'match_locked', message: `${m.displayLabel ?? 'Este partido'} ya cerró: los pronósticos se cierran 15 minutos antes del primer partido del día.` }, { status: 400 });
    }
    if (!isMatchOpen(m, phaseMatches, now)) {
      return NextResponse.json({ error: 'teams_not_loaded', message: 'Este partido todavía no tiene equipos definidos.' }, { status: 409 });
    }
    // Fase final: no hay empates (se definen en penales), hay que elegir ganador.
    if (phase === 'final' && p.predicted_home_score === p.predicted_away_score) {
      return NextResponse.json(
        { error: 'draw_not_allowed', message: 'En la Fase Final no hay empates: elige quién gana.' },
        { status: 400 },
      );
    }
  }

  const SEAL_SECRET = process.env.SEAL_SECRET!;
  const submittedAt = new Date();
  let phaseSeal = '';
  let allPreds: { matchId: string; h: number; a: number }[] = [];

  try {
    await db.transaction(async (tx) => {
      for (const p of predictions) {
        const m = byId.get(p.match_id)!;
        const seal = generateSeal(
          { v: '1.0', type: 'match_prediction', match_code: m.matchCode, user_id: userId, data: { home_score: p.predicted_home_score, away_score: p.predicted_away_score } },
          SEAL_SECRET,
        );
        const values = { predictedHomeScore: p.predicted_home_score, predictedAwayScore: p.predicted_away_score, seal, submittedAt };
        await tx
          .insert(matchPredictions)
          .values({ userId, matchId: p.match_id, ...values })
          .onConflictDoUpdate({ target: [matchPredictions.userId, matchPredictions.matchId], set: values });
      }

      allPreds = await tx
        .select({ matchId: matchPredictions.matchId, h: matchPredictions.predictedHomeScore, a: matchPredictions.predictedAwayScore })
        .from(matchPredictions)
        .innerJoin(matches, eq(matches.id, matchPredictions.matchId))
        .where(and(eq(matchPredictions.userId, userId), eq(matches.phase, phase)));

      phaseSeal = generatePhaseSeal(
        phase,
        allPreds.map((r) => ({ match_code: byId.get(r.matchId)!.matchCode, h: r.h, a: r.a })),
        SEAL_SECRET,
      );
      const sub = { matchesInPhase: allPreds.length, submittedAt, phaseSeal };
      await tx
        .insert(phaseSubmissions)
        .values({ userId, phase, ...sub })
        .onConflictDoUpdate({ target: [phaseSubmissions.userId, phaseSubmissions.phase], set: sub });

      await tx.insert(auditLog).values({
        eventType: 'phase_submitted',
        userId,
        payload: { phase, saved: predictions.length, total: allPreds.length, phase_seal: phaseSeal },
      });
    });
  } catch (err) {
    console.error(`[POST /api/phases/${phase}/predictions/submit] transaction failed:`, err);
    return NextResponse.json({ error: 'internal', message: 'No pudimos guardar. Intenta de nuevo.' }, { status: 500 });
  }

  const shortcode = phaseSeal.slice(0, 8);

  try {
    const picks = allPreds
      .map((r) => ({ m: byId.get(r.matchId)!, h: r.h, a: r.a }))
      .sort((x, y) => x.m.startsAt.getTime() - y.m.startsAt.getTime())
      .map(({ m, h, a }) => ({ home: homeName(m) ?? 'Por definir', away: awayName(m) ?? 'Por definir', h, a }));
    await sendEmail({
      to: session.user.email!,
      subject: `Tus pronósticos de ${PHASE_LABELS[phase]} · Copa Brake Station`,
      html: comprobanteHtml({ phase: PHASE_LABELS[phase], shortcode, submittedAt, picks }),
    });
  } catch (err) {
    console.error('[email] resend send failed:', err);
  }

  return NextResponse.json(
    { phase_seal: phaseSeal, shortcode, submitted_at: submittedAt.toISOString(), total: allPreds.length },
    { status: 201 },
  );
}
