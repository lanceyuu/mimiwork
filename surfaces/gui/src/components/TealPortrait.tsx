import { tealPose, type Pose, type PortraitProps } from "./tealMotion";

const ink = "#069285";

// Shapes follow the first seated drawing, including its little three-point
// fringe and the curved corners of the eyes. Lid arcs change direction when
// Mimi smiles. The nose and tongue move independently of the jaw.
function Eye({ p, side }: { p: Pose; side: number }) {
  const close = Math.max(p.blink, side < 0 ? p.wink : 0);
  const x = 96 + 19.6 * side + p.gazeX;
  const y = 66 + p.gazeY;
  const lid = close > .72 ? 1 : 0;
  const arc = 7 - 14 * Math.max(p.smile, p.wink);
  const brow = Math.abs(p.brow);
  return (
    <g>
      <g transform={`translate(${x} ${y}) scale(1 ${1 - .85 * close})`} fill={ink} stroke="none" opacity={1 - lid}>
        <ellipse rx="6.85" ry="8.6" />
        <circle cx="-1.6" cy="-2.6" r="2.05" fill="white" />
      </g>
      <path d={`M${x - 7} ${y + 3} q7 ${arc} 14 0`} opacity={lid} fill="none" strokeWidth="4.8" />
      {brow > 0 && (
        <path transform={`translate(${96 + side * 19.6} 53) scale(${side} 1) rotate(${-31 * p.brow})`}
          d="M-7 0 Q-1 -2 6 0" opacity={brow} strokeWidth="4.6" fill="none" />
      )}
    </g>
  );
}

function Muzzle({ p }: { p: Pose }) {
  const opening = 1 - p.closed;
  const width = 12.5 + 2.8 * p.smile - 4.7 * p.sigh;
  const bend = 6 - 13 * p.frown + 2 * p.smile;
  const depth = 11 * opening + 4 * p.smile;
  const reach = 8 * p.tongue;
  return (
    <g transform={`translate(96 ${101 - 3 * p.yawn + 2 * p.sigh})`} strokeWidth="4.5">
      <g transform={`translate(0 ${-14 - 3.6 * p.yawn - 3 * p.sniff}) scale(${1 + p.sniff * .13} ${1 + p.sniff * .09})`}>
        <path stroke="none" fill={ink} d="M-11.8 -.1 C-11.9 -9.5 11.6 -9.7 11.6 0 C11.6 5.3 4.7 8.1 -.2 8 C-6 7.8 -11.8 5 -11.8 -.1Z" />
      </g>
      {p.yawn > 0 && (
        <g transform={`scale(${p.yawn} ${p.yawn})`}>
          <ellipse cy="9" rx="11" ry="14.5" fill={ink} />
          <path d="M-7.5 15 Q0 6 7.5 15 Q0 26 -7.5 15Z" stroke="none" />
        </g>
      )}
      <g opacity={p.yawn > .24 ? 0 : 1}>
        {opening > .1 && (
          <path d={`M-10 2 Q-8 ${1 + depth * 1.14} 0 ${1 + depth}
            Q8 ${1 + depth * 1.14} 10 2`} fill="white" />
        )}
        <path fill="none" d={`M${-width - 1} 0 Q${-width * .53} ${bend * .56} 0 ${bend * .5 + 1.25 * opening}
          Q${width * .53} ${bend * .56} ${width + 1} 0`} />
        {p.tongue > 0 && (
          <g transform={`translate(0 ${2 + reach * .19}) scale(${p.tongue})`} strokeWidth="3.5">
            <path d={`M-8 1 L-8 ${6 + reach} a8 8 0 0 0 16 0 L8 1`} fill="#ffb5b5" />
            <path d="M0 4v4" strokeWidth="2" />
          </g>
        )}
      </g>
      {p.lick !== 0 && (
        <g transform={`scale(${Math.sign(p.lick)} 1) rotate(${23 * Math.abs(p.lick)}) scale(1 ${Math.abs(p.lick)})`}
          strokeWidth="3.4">
          <path d="M-5 1 Q-6 -7 0 -18 C3 -24 13 -22 12 -14 Q11 -2 3 2 Q-2 5 -5 1Z" fill="#ffb5b5" />
          <path d="M2 -3 L5 -11" fill="none" strokeWidth="1.8" />
        </g>
      )}
    </g>
  );
}

function Head({ p }: { p: Pose }) {
  return (
    <g transform={`translate(${-3 * p.scratch} ${p.nod + 9 * p.crouch - 2 * p.lift + p.breath}) rotate(${p.roll} 96 87)`}>
      <path stroke="none" d="M52 56 L54 32 L69 25 L72 16 L90 20 L86 9 L103 21 L121 17 L123 26 L139 33
        L148 79 L140 96 L133 107 L59 107 L52 96 L44 79Z" />
      <path fill="none" d="M54 32 Q63 23 78 27 M70 17 Q78 14 89 20 M86 9 Q95 8 100 16
        M105 21 Q112 14 122 17 M114 28 Q128 22 138 32" />
      <path d="M133 90 Q149 111 135 113 Q130 125 123 122 Q96 138 69 122
        Q61 125 56 113 Q43 111 59 90" />
      {[-1, 1].map(side => (
        <g key={side} transform={`translate(96 0) scale(${-side} 1) translate(-96 0) rotate(${p.ear} 62 44)`}>
          <path d="M63 36 C48 43 20 70 18 83 Q14 97 30 104 Q38 116 50 112 Q46 99 53 89
            C51 73 52 62 63 52" />
          <path d="M30 104 Q30 99 31 95 M48 110 Q46 96 59 90" fill="none" strokeWidth="4.6" />
        </g>
      ))}
      <Eye side={-1} p={p} />
      <Eye side={1} p={p} />
      <Muzzle p={p} />
      {p.tear > 0 && (
        <g transform={`translate(${75 - 6 * p.drop} ${78 + 23 * p.drop}) scale(${p.tear})`}>
          <path d="M0 -3 Q-5 3 -5 6 A5 5 0 0 0 5 6 Q5 3 0 -3Z" fill="#91d8f8" stroke="#358ba7" strokeWidth="1.9" />
          <path d="M-2 5 Q-2 7 0 8" stroke="white" strokeWidth="1.8" />
        </g>
      )}
    </g>
  );
}

function Body({ p }: { p: Pose }) {
  // The chest settles into the space between the forelegs. In flight the rear
  // legs draw in, then the front paws uncurl just before contact.
  const tuck = 17 * p.lift;
  const shoulder = 5 * p.crouch + .5 * p.nod - 7 * p.fold;
  return (
    <>
      <g transform={`translate(0 ${-tuck})`}>
        <path transform={`rotate(${p.tail} 139 161)`} d="M135 152 Q158 155 153 136
          C159 126 176 142 165 156 Q159 166 144 168Z" />
        {[-1, 1].map(side => (
          <g key={side} transform={`translate(96 0) scale(${-side} 1) translate(-96 0)`}>
            <g transform={`rotate(${-16 * p.fold} 61 153)`}>
              <path d="M58 148 Q32 159 40 180 Q34 194 59 191 L79 183 L75 149Z" />
              <path d="M40 180 L43 178 M48 190 L49 184" strokeWidth="4.3" fill="none" />
            </g>
          </g>
        ))}
      </g>
      <path d={`M54 ${153 - tuck} Q41 ${125 + shoulder} 72 ${114 + shoulder}
        H119 Q150 ${125 + shoulder} 138 ${153 - tuck}
        L130 ${178 - tuck} Q96 ${195 - tuck} 62 ${178 - tuck}Z`} />
      {[-1, 1].map(side => {
        const reach = side < 0 ? p.paw : 0;
        const tip = 199 - tuck - 7 * p.fold - 16 * reach;
        const pivot = 141 + shoulder;
        return (
          <g key={side} transform={`translate(96 0) scale(${-side} 1) translate(-96 0) rotate(${19 * reach + 6 * p.fold} 62 ${pivot})`}>
            <path d={`M58 ${pivot} Q50 ${148 + shoulder} 58 ${tip - 18}
              C51 ${tip - 4} 60 ${tip + 2} 74 ${tip}
              C95 ${tip + 2} 96 ${tip - 4} 86 ${163 + shoulder - p.fold * 6 - 4 * reach}
              Q78 ${162 + shoulder - 6 * p.fold} 74 ${155 + shoulder - 6 * p.fold}`} />
            <path d={`M68 ${tip - 12} Q65 ${tip - 8} 67 ${tip - 1} M79 ${tip - 11} Q76 ${tip - 6} 78 ${tip}`}
              strokeWidth="4.1" fill="none" />
          </g>
        );
      })}
      <path d={`M84 ${161 - 6 * p.fold + shoulder} Q96 ${180 - 6 * p.fold + shoulder} 108 ${161 - 6 * p.fold + shoulder}`}
        fill="none" strokeWidth="4.8" />
    </>
  );
}

function HindPaw({ p }: { p: Pose }) {
  // The hock extends from the left haunch as the toes reach the ear.
  const x = 46 - 18 * Math.sin(Math.PI * p.scratch) - 7 * p.scratch + 6 * p.rub;
  const y = 178 - 59 * p.scratch - 12 * p.rub;
  return (
    <g opacity={Math.min(1, p.scratch * 5)}>
      <path d={`M55 184 Q11 177 ${x - 11} ${y + 3} L${x + 10} ${y}
        Q38 149 55 156`} />
      <g transform={`translate(${x} ${y}) rotate(${14 + 24 * p.rub})`}>
        <path d="M-11 8 C-18 -9 -7 -20 1 -14 C10 -18 19 -6 11 8 Q7 16 0 16 Q-7 16 -11 8Z" />
        <path d="M-4 -14 l1 7 M4 -14 l1 7" strokeWidth="3.7" fill="none" />
      </g>
    </g>
  );
}

export function TealPortrait(props: PortraitProps) {
  const p = tealPose(props);
  return (
    <svg aria-hidden="true" viewBox="-8 0 208 208" width="100%" height="100%"
      stroke={ink} strokeWidth="5.9" fill="white" strokeLinejoin="round" strokeLinecap="round">
      <Body p={p} />
      <Head p={p} />
      {p.scratch > 0 && <HindPaw p={p} />}
      {p.heart > 0 && (
        <g transform={`translate(${26 - 5 * p.heart} ${131 - p.heart * 27}) rotate(-14) scale(${p.heart})`}>
          <path d="M0 13 C-27 -2 -12 -20 0 -9 C12 -20 27 -2 0 13Z" fill="#ff93a3" stroke="#cf566c" strokeWidth="2.4" />
          <path d="M-10 -4 Q-10 -8 -6 -8" fill="none" stroke="white" strokeWidth="2.5" />
        </g>
      )}
    </svg>
  );
}
