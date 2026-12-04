// Reglas de cierre de pronósticos. Puro (sin db) para que el cliente
// (PhaseForm) y el server usen exactamente la misma regla.
//
// La jornada entera cierra 15 min antes de su PRIMER partido. Esto es solo la
// ventana de pronóstico; el candado de "no cambiar equipos de un partido que ya
// va a empezar" sigue siendo por partido (lockoutAt / isMatchLocked).

export const LOCKOUT_MINUTES = 15;

type When = { startsAt: Date | string };
type Teams = {
  refaccionariaHome: string | null;
  refaccionariaAway: string | null;
};

const time = (d: Date | string) => new Date(d).getTime();

export function lockoutAt(startsAt: Date | string): Date {
  return new Date(time(startsAt) - LOCKOUT_MINUTES * 60_000);
}

export function isMatchLocked(startsAt: Date | string, now: Date = new Date()): boolean {
  return now.getTime() >= lockoutAt(startsAt).getTime();
}

/** Cierre de la jornada: 15 min antes de su primer partido. null si no hay partidos. */
export function phaseLockoutAt(phaseMatches: When[]): Date | null {
  if (phaseMatches.length === 0) return null;
  return lockoutAt(new Date(Math.min(...phaseMatches.map((m) => time(m.startsAt)))));
}

type Grouped = When & { phase: string };
const meridaDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Merida' }); // YYYY-MM-DD

/**
 * Cierre de un partido = el de su grupo. Grupo: la jornada; en la Fase Final, los
 * partidos del mismo día en Mérida (semis el sábado; 3er lugar y Gran Final el domingo).
 */
export function matchLockoutAt<M extends Grouped>(m: M, matches: M[]): Date {
  const day = (x: Grouped) => meridaDay.format(new Date(x.startsAt));
  const group = matches.filter((x) => x.phase === m.phase && (m.phase !== 'final' || day(x) === day(m)));
  return phaseLockoutAt([m, ...group])!; // m va incluido: nunca vacío
}

/** Cerrada cuando todos sus grupos cerraron. Sin partidos cuenta como cerrada: no hay nada que pronosticar. */
export function isPhaseLocked(phaseMatches: Grouped[], now: Date = new Date()): boolean {
  return phaseMatches.every((m) => now.getTime() >= matchLockoutAt(m, phaseMatches).getTime());
}

export function teamsAssigned(m: Teams): boolean {
  return Boolean(m.refaccionariaHome && m.refaccionariaAway);
}

/**
 * Se puede pronosticar: su grupo no ha cerrado (matchLockoutAt) y el partido tiene equipos.
 * Fase Final: 3er lugar y Gran Final salen de las semis, así que se pronostican
 * "Por definir" en cuanto el admin asigna las semifinales.
 * `matches` puede traer todas las jornadas; se filtra por la del partido.
 */
export function isMatchOpen<M extends Teams & When & { phase: string }>(m: M, matches: M[], now: Date = new Date()): boolean {
  if (now.getTime() >= matchLockoutAt(m, matches).getTime()) return false;
  const phaseMatches = matches.filter((x) => x.phase === m.phase);
  return teamsAssigned(m) || (m.phase === 'final' && phaseMatches.some(teamsAssigned));
}
