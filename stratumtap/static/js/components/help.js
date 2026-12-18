// Plain-language explanations for the jargon on tiles and chips.
//
// tile() and chip() turn any label found in GLOSSARY into a button. One shared
// popover lives on <body>, so the data can keep refreshing underneath it, and it
// opens on click or tap: hover tooltips do not exist on a touch screen.

import { el } from './tiles.js';

export const GLOSSARY = {
  'Last offset': 'How far off the clock was when chrony last corrected it. It jumps around; that is normal.',
  'RMS offset': 'The typical size of recent clock errors. Smaller is better. It stays high for a while after a restart.',
  Frequency: 'How fast or slow the server\'s own clock would run if chrony did not correct it, in parts per million. Any steady value is fine.',
  'Residual freq': 'How much of that speed error chrony has not corrected yet. Near zero once settled.',
  Skew: 'How unsure chrony is about the clock\'s speed. Smaller means more certain.',
  'Root delay': 'Network round-trip time to the original time source. Almost zero with GPS attached directly.',
  'Root dispersion': 'The error that may have built up between the original time source and this server. Smaller is better.',
  'Update interval': 'Time between chrony\'s last two clock corrections.',
  'Ref time': 'When chrony last took a reading from its time source.',
  'Data age': 'How long ago this page\'s server last asked chrony for its status.',
  'Altitude (MSL)': 'Height above mean sea level, as shown on a map.',
  'Altitude (HAE)': 'Height above the mathematical Earth shape GPS uses. It can differ from sea level by tens of meters.',
  'Track (true)': 'Direction of travel from true north. Meaningless when the antenna is not moving.',
  Climb: 'Vertical speed. On a fixed antenna this is just noise around zero.',
  'GPS time': 'The time inside the last position report. "ept" is the receiver\'s own estimate of its error.',
  '2D error (EPH)': 'Estimated horizontal position error.',
  '3D error (SEP)': 'Estimated position error including height. Always larger than the 2D error.',
  'Fix age (cgps)': 'How old the last position report was when it was sent. Hundreds of milliseconds is normal over a serial line. It is not a clock error.',
  'GPS→system offset': 'The system clock compared with GPS time, as measured by gpsd. With PPS it should be microseconds or less.',
  'Leap seconds': 'The current difference between GPS time and UTC, in whole seconds. Not every receiver reports it.',
  'PPS offset': 'The system clock compared with the receiver\'s once-a-second pulse. This is the precise comparison.',
  'TOFF offset': 'How late the GPS text message arrives over the serial line. Hundreds of milliseconds is normal and does not affect clock accuracy.',
  HDOP: 'Horizontal satellite geometry. Lower is better; under 2 is good.',
  VDOP: 'Vertical satellite geometry. Lower is better.',
  PDOP: '3D position satellite geometry. Lower is better; under 2 is good.',
  TDOP: 'Satellite geometry for time. Lower is better.',
  GDOP: 'Overall satellite geometry, including time. Lower is better.',
  XDOP: 'East-west satellite geometry. Lower is better.',
  YDOP: 'North-south satellite geometry. Lower is better.',
  'EPX (longitude)': 'Estimated east-west position error.',
  'EPY (latitude)': 'Estimated north-south position error.',
  'EPV (vertical)': 'Estimated height error.',
  'EPH (2D CEP)': 'Estimated horizontal position error: the solid circle on the map.',
  'SEP (3D)': 'Estimated position error including height: the dashed circle on the map.',
  'EPS (speed)': 'Estimated speed error.',
  'EPD (track)': 'Estimated direction error.',
  'EPT (time)': 'The receiver\'s own estimate of its time error. It does not apply to PPS, which is far better.',
};

let pop = null;
let anchor = null;   // the [data-k] tile or chip the popover belongs to

function close(refocus = false) {
  if (!pop || pop.hidden) return;
  pop.hidden = true;
  const btn = anchor && anchor.querySelector('button.help');
  if (btn) {
    btn.setAttribute('aria-expanded', 'false');
    if (refocus) btn.focus();
  }
  anchor = null;
}

function open(host) {
  close();
  anchor = host;
  const term = host.dataset.k;
  pop.replaceChildren(el('strong', { text: term }), el('span', { text: GLOSSARY[term] }));
  pop.hidden = false;
  host.querySelector('button.help').setAttribute('aria-expanded', 'true');

  // Below the item, or above it when there is no room; always on screen.
  const r = host.getBoundingClientRect();
  const p = pop.getBoundingClientRect();
  const left = Math.max(8, Math.min(innerWidth - p.width - 8, r.left));
  const below = r.bottom + 6;
  const top = below + p.height <= innerHeight - 8 ? below : Math.max(8, r.top - p.height - 6);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
}

export function initHelp() {
  pop = el('div.help-pop', { role: 'status', hidden: true });
  document.body.append(pop);
  document.addEventListener('click', (e) => {
    if (pop.contains(e.target)) return;
    // The whole tile is the target, so it is easy to hit with a finger.
    const host = e.target.closest('.has-help');
    if (host && host !== anchor) open(host); else close();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(true); });
  window.addEventListener('scroll', () => close(), { passive: true });
  window.addEventListener('resize', () => close());
  window.addEventListener('hashchange', () => close());
}
