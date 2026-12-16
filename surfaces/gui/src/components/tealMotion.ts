import type { SceneName, SceneSample } from "./MimiScenes";

// Seconds. The visitor and mood timelines come from the same clock as Classic.
export const GESTURES = {
  thinking: 4, wink: 2, tired: 2, happy: 2, love: 2, tongue: 2,
  groom: 4, yawn: 4, sniff: 3, happyHop: 4, scratch: 2.5, sleep: 1, wake: 1.5,
};
export type Gesture = keyof typeof GESTURES;
export type PortraitProps = { action: Gesture | SceneName; progress: number; sample?: SceneSample };

const tau = 2 * Math.PI;
function ease(t: number, a: number, b: number) {
  const x = Math.max(0, Math.min(1, (t - a) / (b - a)));
  return x * x * (3 - 2 * x);
}
export function hold(t: number, a: number, b: number, c: number, d: number) {
  return ease(t, a, b) * (1 - ease(t, c, d));
}
function pulse(t: number, a: number, b: number, c: number) {
  return hold(t, a, b, b, c);
}

// All angles are in degrees. Linear measurements use the original 192 × 208
// drawing. Animate the parts from their joints, keeping the planted paws fixed.
export function tealPose({ action, progress, sample }: PortraitProps) {
  const sheet = sample?.sheet ?? action;
  const time = sample?.time ?? 0;
  let u = sample ? Math.max(0, Math.min(1,
    (time - sample.expressionStart) / (sample.expressionEnd - sample.expressionStart),
  )) : progress;
  // Timed scenes return to their first sheet after the final cue. The
  // dream's first sheet ends asleep, so take its opening pose at that point.
  if (sample && time >= sample.expressionEnd) u = 0;
  if (sheet === "sleep" && sample) u = (time - sample.expressionStart) % 1;
  const t = u * tau;
  const beat = hold(u, .02, .25, .71, .98);
  let roll = sample?.lean ?? 0;
  let nod = 0, ear = 0, tail = 0, gazeX = 0, gazeY = 0;
  let blink = 0, wink = 0, smile = 0, closed = 0, frown = 0;
  let tongue = 0, lick = 0, yawn = 0, sniff = 0, heart = 0;
  let fold = 0, lift = 0, crouch = 0, paw = 0, scratch = 0, rub = 0;
  let brow = 0, tear = 0, drop = 0, sigh = 0;
  let breath = Math.sin(t);
  switch (sheet) {
    case "thinking":
      roll += 6 * beat;
      closed = beat;
      gazeX = beat * (7 * ease(u, .38, .57) - 3.5);
      gazeY = -4 * beat;
      ear = 6 * pulse(u, .2, .28, .47);
      blink = pulse(u, .69, .74, .79);
      break;
    case "wink":
      wink = hold(u, .19, .34, .57, .74);
      roll -= 6 * wink;
      ear = 8 * pulse(u, .16, .36, .65);
      smile = wink * .62;
      tail = 12 * Math.sin(3 * t) * beat;
      break;
    case "tired":
      blink = .84 * pulse(u, .04, .2, .35) + hold(u, .37, .52, .66, .91);
      nod = 7 * pulse(u, .28, .64, .99);
      ear = -5 * beat;
      closed = beat;
      roll += 3 * blink;
      break;
    case "happy":
    case "love":
      smile = hold(u, .07, .27, .73, .94);
      blink = hold(u, .22, .34, .64, .76);
      tail = 17 * Math.sin(3 * t) * beat;
      ear = 9 * Math.sin(2 * t) * beat;
      if (sheet === "love") {
        heart = hold(u, .1, .32, .62, .94);
        roll -= 9 * smile;
        tongue = .75 * smile;
      } else {
        nod = 3 * Math.sin(t * 2) * beat;
        paw = .62 * pulse(u, .13, .52, .85);
      }
      break;
    case "tongue":
      tongue = hold(u, .06, .26, .76, .95) * (.91 + .09 * Math.sin(t * 3));
      roll = 5 * beat;
      tail = 13 * Math.sin(4 * t) * beat;
      wink = pulse(u, .58, .66, .74);
      break;
    case "groom":
      lick = hold(u, .5, .68, .75, .91) - hold(u, .07, .23, .29, .41);
      roll = 6 * lick;
      gazeX = 3 * lick;
      closed = beat;
      blink = pulse(u, .15, .26, .37) + pulse(u, .59, .71, .82);
      break;
    case "yawn": {
      const drifting = action === "dream" ? ease(u, .59, .98) : 0;
      yawn = hold(u, .1, .4, .52, .76);
      blink = Math.max(hold(u, .1, .32, .78, .97), drifting);
      closed = Math.max(beat, drifting);
      nod = -2 * yawn + 6 * Math.max(pulse(u, .5, .79, 1), drifting);
      ear = 7 * yawn - 4 * drifting;
      break;
    }
    case "sniff":
      sniff = pulse(u, .06, .21, .4) + pulse(u, .46, .63, .86);
      closed = beat;
      gazeY = 2 * sniff;
      nod = -2 * sniff;
      ear = 6 * sniff;
      tail = 7 * Math.sin(2 * t);
      break;
    case "happyHop":
      // Tuck the paws in flight. The ears lag on takeoff and rebound on landing.
      for (const center of [.28, .72]) {
        const d = u - center;
        lift += Math.max(0, 1 - (d / .112) ** 2);
        fold += pulse(d, -.13, -.01, .125);
        crouch += pulse(d, -.24, -.149, -.102) + pulse(d, .093, .15, .226);
        ear += 15 * pulse(d, -.1, .051, .19) - 5 * pulse(d, -.18, -.12, -.04);
      }
      roll += 3 * lift * (u < .5 ? 1 : -1);
      smile = beat;
      blink = crouch;
      tail = 15 * Math.sin(4 * t) * beat;
      break;
    case "scratch":
      scratch = hold(u, .04, .27, .75, .95);
      rub = scratch * (.5 - .5 * Math.cos(6 * t));
      roll = -9 * scratch - 3 * rub;
      nod = 5 * scratch + 2.5 * rub;
      ear = 4 * scratch + 8 * rub;
      blink = hold(u, .16, .3, .7, .85);
      closed = scratch;
      break;
    case "sleep":
    case "wake": {
      const rest = sheet === "sleep" ? 1 : 1 - ease(u, .13, .76);
      const stretch = sheet === "sleep" ? 0 : pulse(u, .33, .71, 1);
      breath *= .75;
      closed = rest;
      blink = sheet === "sleep" ? 1 : 1 - ease(u, .12, .38) + pulse(u, .4, .5, .61);
      nod = 6 * rest - 2 * stretch;
      ear = -4 * rest + 11 * stretch;
      roll = 5 * stretch;
      tail = 14 * stretch * Math.sin(t * 2);
      break;
    }
  }

  if (action === "sad" || action === "angry") {
    const mad = action === "angry";
    const emotion = mad ? hold(time, .2, .87, 3.7, 5.37) : hold(time, .26, 1.38, 4.42, 5.76);
    const huff = mad ? pulse(time, .91, 1.33, 1.86) + pulse(time, 1.67, 2.08, 2.52) : 0;
    brow = (mad ? 1 : -1) * emotion;
    closed = emotion;
    frown = emotion;
    gazeY = mad ? 0 : 3 * emotion;
    ear = mad ? 8 * huff : -7 * emotion;
    nod += 4 * huff + (mad ? 0 : 5 * emotion);
    tail = -13 * emotion;
    sniff = huff;
    if (!mad) {
      tear = hold(time, 1.2, 1.82, 4.15, 4.97);
      drop = ease(time, 1.8, 4.63);
      blink = .77 * pulse(time, 4.08, 4.64, 5.12);
      roll = -5 * emotion;
    }
  } else if (action === "bored") {
    sigh = hold(time, 2.12, 2.61, 3.18, 3.72);
    blink = Math.max(blink, .5 * hold(time, .3, .86, 2.6, 3.7));
    closed = Math.max(closed, sigh);
    gazeY = Math.max(gazeY, -1.5);
  } else if (action === "puzzled") {
    roll += 7 * pulse(time, .15, 1.12, 2.16) - 13 * pulse(time, 2.16, 3.15, 4.3);
    brow = -.6 * hold(time, .38, .91, 3.59, 4.21);
  } else if (action === "ball") {
    paw = hold(time, 3.15, 3.65, 3.8, 4.28);
    nod += 6 * paw;
  }

  // Follow the visitors with the eyes. Keep the nose still when the butterfly
  // lands and bring the near paw forward just as the ball bounces away.
  const visitor = sample?.visitor;
  if (visitor && Number.isFinite(visitor.x)) {
    const weight = visitor.opacity;
    gazeX = 4 * weight * Math.tanh((visitor.x - 50) / 18);
    gazeY = 3 * weight * Math.tanh((visitor.y - 33) / 17);
    if (action === "butterfly") roll *= 1 - weight;
  } else if (action === "bluebird") {
    const perch = hold(time, .1, .9, 3.77, 5.71);
    gazeX = -4 * perch;
    gazeY = -3.4 * perch;
    roll *= 1 - perch;
    ear *= 1 - perch;
  } else if (action === "duckling" || action === "mapleLeaf") {
    const duck = action === "duckling";
    const tracking = hold(time, .08, .83, 4.84, 5.92);
    gazeX = 4 * tracking * (2 * ease(time, 1.65, 4.5) - 1) * (duck ? 1 : -1);
    gazeY = duck ? 3 * tracking : 3 * Math.sin(time - 2.18) * tracking;
  }

  return { roll, nod, ear, tail, gazeX, gazeY, blink, wink, smile, closed, frown, tongue,
    lick, yawn, sniff, heart, fold, lift, crouch, paw, scratch, rub, brow, tear, drop, sigh, breath };
}
export type Pose = ReturnType<typeof tealPose>;
