// One verdict for the whole page: is this server healthy right now?
//
// Pure functions, no DOM: app.js renders the verdict strip, tab title and icon
// from assess(), and the dashboard colours its pills from the same result, so
// the parts of the page can never disagree.

import * as F from './format.js';

/** Server-side data older than this is suspect / no longer trustworthy. */
export const AGE_WARN_S = 15;
export const AGE_CRIT_S = 60;

/** chrony's reference ID when it serves its own undisciplined clock (`local`). */
const LOCAL_REFID = '7F7F0101';

const OFFSET_WARN_S = 1e-4;

/** null while fresh, else 'warning' | 'critical'. */
export function ageLevel(ageS) {
  if (!F.isNum(ageS) || ageS <= AGE_WARN_S) return null;
  return ageS > AGE_CRIT_S ? 'critical' : 'warning';
}

/** 'none' | 'local' | 'network' | 'refclock': what is steering the clock. */
export function referenceKind(ntp) {
  if (!ntp || ntp.available === false) return 'none';
  if (ntp.reference_id === LOCAL_REFID && !ntp.reference_name) return 'local';
  if (ntp.synchronized !== true) return 'none';
  // Only a directly attached reference clock (PPS, GPS) puts chrony at stratum 1.
  return ntp.stratum === 1 ? 'refclock' : 'network';
}

/**
 * assess({status, connection, ageS, refreshS, idle}) → {level, headline, detail, short, stale}
 *
 * ageS  seconds since the browser last got a status payload
 * idle  why polling is off on purpose ('Paused', …), or null
 * level 'good' | 'warning' | 'critical' | 'neutral'
 * stale true when the values on screen are only the last known ones
 * short label for the tab title, null when healthy
 */
export function assess({ status, connection, ageS, refreshS = 2, idle = null }) {
  const out = (level, headline, detail, short, stale = false) =>
    ({ level, headline, detail, short, stale });
  const lastKnown = `Showing last known values from ${F.duration(ageS)} ago.`;

  if (!status) {
    return connection === 'failing'
      ? out('critical', 'Server unreachable', 'No data received yet.', 'Unreachable')
      : out('neutral', 'Checking status…', '', null);
  }
  if (connection === 'failing') {
    return out('critical', 'Server unreachable', lastKnown, 'Unreachable', true);
  }
  if (idle && ageS > AGE_WARN_S) return out('neutral', idle, lastKnown, 'Paused', true);
  if (!idle && ageS > Math.max(AGE_WARN_S, 2.5 * refreshS)) {
    return out('warning', 'Data is out of date', lastKnown, 'Out of date', true);
  }

  const n = status.ntp || {};
  const g = status.gps || {};
  const kind = referenceKind(n);
  const offset = F.siSeconds(n.system_offset_s, { sign: true });

  if (!status.ntp || n.available === false) {
    return out('critical', 'Time status unavailable', n.error || 'No data from chrony.', 'No chrony data');
  }
  if (ageLevel(n.age_s) === 'critical') {
    return out('critical', 'Time data has stopped updating',
      `Last chrony reading was ${F.duration(n.age_s)} ago.`, 'Stale');
  }
  if (kind === 'local') {
    return out('critical', 'Not synchronized', 'Running on its own local clock, with no GPS or network reference.', 'Not synced');
  }
  if (kind === 'none') {
    return out('critical', 'Not synchronized', 'chrony has no usable time source.', 'Not synced');
  }
  if (ageLevel(n.age_s)) {
    return out('warning', 'Time data is late', `Last chrony reading was ${F.duration(n.age_s)} ago.`, 'Stale');
  }
  if (kind === 'network') {
    return out('warning', 'Running on network backup',
      `Synchronized to ${n.reference_name || 'a network server'} at stratum ${n.stratum}, not to GPS.`, 'On backup');
  }

  // From here on the clock is locked to a reference clock.
  const locked = `Time is still locked to ${n.reference_name || 'the reference clock'}.`;
  const fix = g.fix || {};
  const used = (g.satellites || {}).used;
  if (!status.gps || g.available === false) {
    return out('warning', 'GPS status unavailable', `${g.error || 'No data from gpsd.'} ${locked}`, 'No GPS data');
  }
  if (ageLevel(g.age_s)) {
    return out(ageLevel(g.age_s), 'GPS data has stopped updating',
      `Last reading was ${F.duration(g.age_s)} ago. ${locked}`, 'GPS stale');
  }
  if (!(fix.mode >= 2)) return out('warning', 'No GPS fix', locked, 'No GPS fix');
  if (Math.abs(n.system_offset_s) >= OFFSET_WARN_S) {
    return out('warning', 'Clock offset is high', `System clock is ${offset} from ${n.reference_name || 'reference'}.`, 'High offset');
  }
  if (n.leap_status && n.leap_status !== 'Normal') {
    return out('warning', 'Leap second pending', `chrony reports: ${n.leap_status}.`, 'Leap second');
  }
  if (F.isNum(used) && used < 4) {
    return out('warning', 'Few satellites in use', `Only ${used} used. ${locked}`, 'Few satellites');
  }
  return out('good', 'Healthy',
    `Locked to ${n.reference_name || 'reference clock'} · stratum ${n.stratum} · clock offset ${offset}`, null);
}
