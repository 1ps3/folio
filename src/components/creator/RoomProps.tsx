import { memo, useId, type CSSProperties } from 'react';
import { decor, props, type Cord, type Decor, type Piece, type Point } from '../../lib/roomSchema';

function Brass({ id }: { id: string }) {
  return (
    <defs>
      <linearGradient id={`${id}`}>
        <stop stopColor="#442410" />
        <stop offset=".13" stopColor="#a97436" />
        <stop offset=".28" stopColor="#f8d990" />
        <stop offset=".37" stopColor="#bf8e48" />
        <stop offset=".57" stopColor="#62411d" />
        <stop offset=".8" stopColor="#af7c3e" />
        <stop offset=".94" stopColor="#53341a" />
        <stop offset="1" stopColor="#d5ab63" />
      </linearGradient>
      <radialGradient id={`ball${id}`} cx=".31" cy=".2" r=".8">
        <stop stopColor="#fff3c3" />
        <stop offset=".12" stopColor="#f0ce87" />
        <stop offset=".43" stopColor="#aa783d" />
        <stop offset=".85" stopColor="#48270f" />
        <stop offset="1" stopColor="#936638" />
      </radialGradient>
    </defs>
  );
}

function FernLeaves() {
  let seed = 721;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const leaves = [];
  for (let j = 0; j < 11; j++) {
    const dir = j % 2 ? 1 : -1,
      len = 45 + rand() * 53,
      rise = j < 4 ? -1.4 + 0.25 * j : j < 8 ? -0.2 : 1.2;
    let x = 80,
      y = 88;
    for (let i = 0; i < 8; i++) {
      const a = x,
        b = y;
      x += (dir * (1 - i / 7) * len) / 4 + rand() * 5 - 2.5;
      y += (rise + i * 0.12) * 10;
      leaves.push(<path key={'stem' + (j * 8 + i)} d={`M${a} ${b}L${x} ${y}`} stroke="#647041" strokeWidth="1.4" />);
      if (!i) continue;
      const angle = (i % 2 ? 80 : -27) * dir + rand() * 50,
        hue = 73 + rand() * 24;
      leaves.push(
        <g key={j * 8 + i} transform={`translate(${x} ${y}) rotate(${angle}) scale(${0.5 + rand() * 0.48})`}>
          <path d="M0 0C-9-10-19 4-5 19L2 31C1 20 22 4 9-2Q4-5 0 0" fill={`hsl(${hue} 31% ${18 + rand() * 13}%)`} />
          <path d="M0 0Q-14-7-9 11L2 31Q-2 12 0 0" fill="#d1c968" opacity=".22" />
          <path d="M0 -2Q-2 7 2 29" fill="none" stroke="#dfe498" opacity=".43" />
        </g>
      );
    }
  }
  return leaves;
}

// Gradients belong to one rendered instance, including palette previews.
export const DecorArt = memo(function DecorArt({ type }: { type: Decor }) {
  const id = 'fc-' + useId();
  switch (type) {
    case 'candle':
      return (
        <>
          <div className="glow"></div>
          <svg viewBox="0 0 126 172">
            <Brass id={id} />
            <defs>
              <linearGradient id={`wax${id}`}>
                <stop stopColor="#d4a85f" />
                <stop offset=".22" stopColor="#f2d296" />
                <stop offset=".72" stopColor="#ffd893" />
                <stop offset="1" stopColor="#a97a44" />
              </linearGradient>
            </defs>
            <g fill={`url(#${id})`} stroke="#402514" strokeWidth=".8">
              <ellipse cx="63" cy="166" rx="51" ry="6" />
              <path d="M12 165q0-8 19-11l22-7 1-24h18l1 24 22 7q19 3 19 11-51 7-102 0" />
              <ellipse cx="63" cy="157" rx="32" ry="4" />
              <ellipse cx="63" cy="139" rx="14" ry="12" fill={`url(#ball${id})`} />
              <path d="M48 132q-26-4-29-18h88q-3 14-29 18Z" />
              <ellipse cx="63" cy="114" rx="45" ry="6" />
              <rect x="42" y="97" width="42" height="19" rx="4" />
              <ellipse cx="63" cy="99" rx="25" ry="4" />
              <path d="M84 108C123 82 130 133 90 122" stroke={`url(#${id})`} strokeWidth="5" fill="none" />
            </g>
            <path fill={`url(#wax${id})`} d="M46 42q5-5 10-3t11 1 13-3v61q-17 4-34 0Z" />
            <path fill="#ffe2a4" d="M46 42q6-4 13-2t21-3v13q-5 15-6-3-11-6-13 3t-1 15q-4 12-6-5V46Z" />
            <path d="M63 42q2-5-1-11" stroke="#56361b" fill="none" strokeWidth="2" />
            <g className="fire">
              <path fill="#ffae26" d="M63 1Q64 12 70 22C77 38 53 41 55 26Q57 18 63 1Z" />
              <path fill="#fff8cd" d="M63 7C65 20 72 25 66 33Q57 38 57 28Z" />
            </g>
          </svg>
        </>
      );
    case 'pillar':
      return (
        <>
          <div className="glow"></div>
          <svg viewBox="0 0 100 142">
            <defs>
              <linearGradient id={`${id}`} x1="0" x2=".9" y2=".55">
                <stop stopColor="#b58341" />
                <stop offset=".28" stopColor="#f4d795" />
                <stop offset=".51" stopColor="#ad8042" />
                <stop offset=".88" stopColor="#fde8ac" />
                <stop offset="1" stopColor="#b68645" />
              </linearGradient>
            </defs>
            <ellipse cx="50" cy="134" rx="41" ry="8" fill="#130d09" opacity=".7" />
            <path
              fill={`url(#${id})`}
              stroke="#78562b"
              d="M13 129Q50 125 45 110L36 98H15V88H85V98H64L55 110Q50 125 87 129L90 135H10Z"
            />
            <ellipse fill="#64431e" stroke="#e4c58b" strokeWidth="2" cx="50" cy="89" rx="35" ry="7" />
            <path fill="#d4b887" d="M30 88V43Q50 49 70 43V88Q50 95 30 88" />
            <path fill="#f6e2b8" d="M31 87V43H55L60 62Q54 60 51 49L42 61L42 88Z" />
            <ellipse cx="50" cy="43" rx="20" ry="5" fill="#fff0c6" />
            <path d="M50 43l-1-12" stroke="#4d291c" strokeWidth="2" />
            <path d="M50 37Q36 34 48 16L53 4C49 17 73 29 50 37" fill="#ffb442" />
            <path d="M49 36Q42 31 51 17Q62 35 49 36" fill="#fffae1" />
          </svg>
        </>
      );
    case 'lamp':
      return (
        <>
          <div className="glow"></div>
          <svg viewBox="0 0 146 210">
            <Brass id={id} />
            <g fill={`url(#${id})`} stroke="#39200c">
              <path d="M69 73h8v102q2 16 37 20v8H32v-8q35-4 37-20Z" />
              <ellipse cx="73" cy="202" rx="49" ry="7" />
              <circle cx="73" cy="171" r="11" />
              <circle cx="73" cy="15" r="8" />
              <path d="M32 20q41-15 82 0l29 72H3Z" />
            </g>
            <path d="M32 20L3 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M35.5 20L9 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M39 20L15 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M42.5 20L21 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M46 20L27 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M49.5 20L33 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M53 20L39 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M56.5 20L45 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M60 20L51 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M63.5 20L57 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M67 20L63 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M70.5 20L69 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M74 20L75 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M77.5 20L81 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M81 20L87 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M84.5 20L93 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M88 20L99 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M91.5 20L105 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M95 20L111 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M98.5 20L117 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M102 20L123 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M105.5 20L129 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M109 20L135 91" stroke="#ffe4a2" opacity=".5" />
            <path d="M112.5 20L141 91" stroke="#ffe4a2" opacity=".5" />
            <ellipse cx="73" cy="92" rx="70" ry="9" fill="#ffd990" stroke="#b48745" strokeWidth="3" />
            <path d="M111 96v42" stroke="#deb570" strokeWidth="2" />
            <circle cx="111" cy="141" r="4" fill={`url(#${id})`} />
          </svg>
        </>
      );
    case 'coffee':
      return (
        <>
          <svg viewBox="0 0 100 100">
            <defs>
              <linearGradient id={`${id}`} x1="0" x2=".9" y2=".55">
                <stop stopColor="#b58341" />
                <stop offset=".28" stopColor="#f4d795" />
                <stop offset=".51" stopColor="#ad8042" />
                <stop offset=".88" stopColor="#fde8ac" />
                <stop offset="1" stopColor="#b68645" />
              </linearGradient>
            </defs>
            <ellipse cx="43" cy="81" rx="42" ry="12" fill="#ae9673" />
            <ellipse cx="43" cy="77" rx="42" ry="12" fill="#ecdec2" stroke="#bea476" strokeWidth="2" />
            <path d="M73 44Q101 33 91 53Q86 64 69 64" fill="none" stroke="#dbc7a4" strokeWidth="8" />
            <path fill="#ebe1cb" stroke="#a38a61" strokeWidth="1" d="M9 39H77Q78 79 44 79T9 39" />
            <path fill="#c6b599" d="M11 40Q19 71 58 76Q19 89 11 40" />
            <ellipse cx="43" cy="39" rx="34" ry="10" fill="#42261e" stroke="#ffefcf" strokeWidth="4" />
            <path d="M15 40Q34 31 66 37" stroke="#b87244" strokeWidth="2" fill="none" />
            <path
              d="M41 30C53 19 34 17 47 4M28 26Q20 21 28 13"
              stroke="#f5dfbf"
              fill="none"
              opacity=".6"
              strokeWidth="1.7"
            />
          </svg>
        </>
      );
    case 'ivy':
      return (
        <>
          <svg viewBox="0 0 160 173">
            <Brass id={id} />
            <path d="M30 86h100l-11 73q-8 23-78 7Z" fill={`url(#${id})`} />
            <ellipse cx="80" cy="86" rx="51" ry="10" fill="#150e07" />
            <path d="M30 91q50 12 100 0" stroke="#f1ca87" strokeWidth="3" fill="none" />
            <FernLeaves />
          </svg>
        </>
      );
    case 'cat':
      return (
        <>
          <svg viewBox="0 0 100 93">
            <defs>
              <linearGradient id={`${id}`} x1="0" x2=".9" y2=".55">
                <stop stopColor="#b58341" />
                <stop offset=".28" stopColor="#f4d795" />
                <stop offset=".51" stopColor="#ad8042" />
                <stop offset=".88" stopColor="#fde8ac" />
                <stop offset="1" stopColor="#b68645" />
              </linearGradient>
            </defs>
            <path d="M38 85Q-6 98 13 56Q20 41 10 31" stroke="#0d0d0d" strokeWidth="9" fill="none" />
            <path
              d="M28 91Q19 66 49 46Q34 36 39 8L53 20Q66 16 73 21L90 7Q94 40 75 47L84 89Q67 94 28 91"
              fill="#11100f"
              stroke="#695c49"
              strokeWidth="1.4"
            />
            <g fill="#dbba67">
              <path d="M45 29q10-3 12 6-10 1-12-6M73 35q1-9 11-6-1 7-11 6" />
              <circle cx="65" cy="40" r="1.7" />
            </g>
            <path d="M48 48q15 6 28 0" stroke="#b44152" fill="none" strokeWidth="3" />
            <circle cx="63" cy="54" r="3" fill={`url(#${id})`} />
          </svg>
        </>
      );
    case 'sphere':
      return (
        <>
          <svg viewBox="0 0 220 251">
            <Brass id={id} />
            <g fill={`url(#${id})`} stroke="#221608" strokeWidth=".7">
              <ellipse cx="110" cy="243" rx="68" ry="8" fill="#180f0b" />
              <path d="M47 241v-6Q50 226 83 225L93 216h34l11 9q30 2 34 10v6q-42 10-125 0" />
              <ellipse cx="110" cy="235" rx="61" ry="5" fill="#332217" />
              <ellipse cx="110" cy="232" rx="55" ry="5" />
              <path d="M69 230Q100 225 102 211L98 204h24l-4 7q4 16 33 19q-45 8-82 0" />
              <ellipse cx="110" cy="218" rx="13" ry="4" />
              <rect x="103" y="189" width="14" height="25" />
              <ellipse cx="110" cy="202" rx="20" ry="4" />
              <path d="M102 211h16l-1 5h-14Z" />
            </g>
            <g transform="translate(110 104)" fill="none" stroke={`url(#${id})`}>
              <circle r="94" stroke="#341d0b" strokeWidth="11" />
              <circle r="94" strokeWidth="9" />
              <circle r="90" stroke="#e9bb6c" strokeWidth="1.2" />
              <circle r="97" stroke="#f5d38a" strokeWidth=".8" />
              {Array.from({ length: 120 }, (_, i) => (
                <path
                  key={i}
                  transform={'rotate(' + i * 3 + ')'}
                  d={'M0 -96v' + (i % 5 ? 2 : 5)}
                  stroke="#3f240f"
                  strokeWidth=".85"
                />
              ))}
              <g transform="rotate(26)">
                <path strokeWidth="3" d="M0 -113v224" />
                <circle cy="-108" r="5.5" fill={`url(#ball${id})`} />
                <ellipse rx="81" ry="80" strokeWidth="3" />
                <ellipse rx="35" ry="81" strokeWidth="4" />
                <ellipse rx="67" ry="81" strokeWidth="2" />
                <ellipse rx="80" ry="24" strokeWidth="3" />
                <circle r="20" fill={`url(#ball${id})`} strokeWidth="1.4" />
                <ellipse rx="79" ry="21" transform="rotate(-53)" strokeWidth="3" />
                <path d="M-81-2C-78 30 74 33 81 0" strokeWidth="5" />
                <path d="M-81-4C-78 28 74 31 81-2" stroke="#f5cf81" />
                <circle cx="-68" cy="16" r="7" fill={`url(#ball${id})`} />
              </g>
              <g transform="rotate(-23)">
                <ellipse rx="105" ry="23" strokeWidth="3.5" />
                <path d="M-105 0C-102 31 102 31 105 0v10C94 41-101 40-105 10Z" fill={`url(#${id})`} stroke="#523010" />
                <path d="M-105 0C-102 31 102 31 105 0" stroke="#fada9d" strokeWidth="1.4" />
                <path d="M-98 10v6" stroke="#4c3114" />
                <path d="M-91 11.928v3" stroke="#4c3114" />
                <path d="M-84 13.714v3" stroke="#4c3114" />
                <path d="M-77 15.357v3" stroke="#4c3114" />
                <path d="M-70 16.857v6" stroke="#4c3114" />
                <path d="M-63 18.214v3" stroke="#4c3114" />
                <path d="M-56 19.428v3" stroke="#4c3114" />
                <path d="M-49 20.5v3" stroke="#4c3114" />
                <path d="M-42 21.428v6" stroke="#4c3114" />
                <path d="M-35 22.214v3" stroke="#4c3114" />
                <path d="M-28 22.857v3" stroke="#4c3114" />
                <path d="M-21 23.357v3" stroke="#4c3114" />
                <path d="M-14 23.714v6" stroke="#4c3114" />
                <path d="M-7 23.928v3" stroke="#4c3114" />
                <path d="M0 24v3" stroke="#4c3114" />
                <path d="M7 23.928v3" stroke="#4c3114" />
                <path d="M14 23.714v6" stroke="#4c3114" />
                <path d="M21 23.357v3" stroke="#4c3114" />
                <path d="M28 22.857v3" stroke="#4c3114" />
                <path d="M35 22.214v3" stroke="#4c3114" />
                <path d="M42 21.428v6" stroke="#4c3114" />
                <path d="M49 20.5v3" stroke="#4c3114" />
                <path d="M56 19.428v3" stroke="#4c3114" />
                <path d="M63 18.214v3" stroke="#4c3114" />
                <path d="M70 16.857v6" stroke="#4c3114" />
                <path d="M77 15.357v3" stroke="#4c3114" />
                <path d="M84 13.714v3" stroke="#4c3114" />
                <path d="M91 11.928v3" stroke="#4c3114" />
                <path d="M98 10v6" stroke="#4c3114" />
              </g>
            </g>
          </svg>
        </>
      );
    case 'clock':
      return (
        <>
          <svg viewBox="0 0 236 211">
            <Brass id={id} />
            <defs>
              <linearGradient id={`case${id}`} x2="0" y2="1">
                <stop stopColor="#785238" />
                <stop offset=".28" stopColor="#331c15" />
                <stop offset=".58" stopColor="#4d3120" />
                <stop offset="1" stopColor="#1b110d" />
              </linearGradient>
              <radialGradient id={`face${id}`}>
                <stop stopColor="#f6e9c6" />
                <stop offset=".78" stopColor="#e2c79c" />
                <stop offset="1" stopColor="#805e30" />
              </radialGradient>
            </defs>
            <path
              d="M17 187v-29Q36 149 36 94A82 82 0 0 1 200 94Q200 149 219 158v29Z"
              fill={`url(#case${id})`}
              stroke="#24130e"
              strokeWidth="4"
            />
            <path
              d="M28 182v-22Q46 140 44 92A74 74 0 0 1 192 92Q190 140 208 160v22Z"
              stroke="#b58d5f"
              strokeWidth="2"
              fill="none"
            />
            <path d="M7 181h222v19H7Z" fill={`url(#case${id})`} stroke="#21130d" strokeWidth="3" />
            <path d="M3 185h230m-227 13h224" stroke={`url(#${id})`} strokeWidth="4" />
            <g fill={`url(#${id})`}>
              <rect x="18" y="201" width="25" height="10" rx="4" />
              <rect x="192" y="201" width="25" height="10" rx="4" />
            </g>
            <g transform="translate(118 94)">
              <circle r="72" fill="#1a100a" />
              <circle r="68" fill={`url(#face${id})`} stroke={`url(#${id})`} strokeWidth="6" />
              <circle r="61" stroke="#6c4a2a" fill="none" />
              {Array.from({ length: 60 }, (_, i) => (
                <path key={i} d={'M0-61v' + (i % 5 ? 2 : 5)} stroke="#522f1b" transform={'rotate(' + i * 6 + ')'} />
              ))}
              <text x="0" y="-44" fontFamily="Georgia,serif" textAnchor="middle" fill="#3c2616" fontSize="12">
                XII
              </text>
              <text x="23.999" y="-37.569" fontFamily="Georgia,serif" textAnchor="middle" fill="#3c2616" fontSize="12">
                I
              </text>
              <text x="41.569" y="-20.000" fontFamily="Georgia,serif" textAnchor="middle" fill="#3c2616" fontSize="12">
                II
              </text>
              <text x="48" y="3.999" fontFamily="Georgia,serif" textAnchor="middle" fill="#3c2616" fontSize="12">
                III
              </text>
              <text x="41.569" y="27.999" fontFamily="Georgia,serif" textAnchor="middle" fill="#3c2616" fontSize="12">
                IV
              </text>
              <text x="23.999" y="45.569" fontFamily="Georgia,serif" textAnchor="middle" fill="#3c2616" fontSize="12">
                V
              </text>
              <text x="5.878e-15" y="52" fontFamily="Georgia,serif" textAnchor="middle" fill="#3c2616" fontSize="12">
                VI
              </text>
              <text x="-23.999" y="45.569" fontFamily="Georgia,serif" textAnchor="middle" fill="#3c2616" fontSize="12">
                VII
              </text>
              <text x="-41.569" y="28.000" fontFamily="Georgia,serif" textAnchor="middle" fill="#3c2616" fontSize="12">
                VIII
              </text>
              <text x="-48" y="4.000" fontFamily="Georgia,serif" textAnchor="middle" fill="#3c2616" fontSize="12">
                IX
              </text>
              <text x="-41.569" y="-20.000" fontFamily="Georgia,serif" textAnchor="middle" fill="#3c2616" fontSize="12">
                X
              </text>
              <text x="-24.000" y="-37.569" fontFamily="Georgia,serif" textAnchor="middle" fill="#3c2616" fontSize="12">
                XI
              </text>
              <circle r="36" stroke="#936b43" fill="none" strokeWidth=".6" />
              <text
                x="0"
                y="19"
                textAnchor="middle"
                fontSize="8"
                fontFamily="Georgia,serif"
                fontStyle="italic"
                fill="#493220"
              >
                Folio
              </text>
              <path d="M0 0 -32-17M0 0 36-23" stroke="#2d2117" strokeWidth="3" strokeLinecap="round" />
              <path d="M0-14V49" stroke="#89432d" transform="rotate(-31)" />
              <circle r="5" fill={`url(#ball${id})`} />
            </g>
          </svg>
        </>
      );
    case 'end':
      return (
        <>
          <svg viewBox="0 0 70 140">
            <Brass id={id} />
            <path fill={`url(#${id})`} stroke="#512f14" d="M2 3h15v22q-1 70 49 85v28H2Z" />
            <path d="M19 72q4 31 34 38H19Z" fill="#311c0a" />
            <rect y="129" width="70" height="10" fill={`url(#${id})`} />
          </svg>
        </>
      );
    case 'box':
      return (
        <>
          <svg viewBox="0 0 260 116">
            <Brass id={id} />
            <path d="M8 12 24 0h212l16 12v103H8Z" fill="#452b20" />
            <rect x="8" y="11" width="244" height="102" rx="4" fill="#563425" stroke="#221510" strokeWidth="5" />
            <path d="M9 16h242" stroke="#130806" opacity=".2" />
            <path d="M9 28h242" stroke="#130806" opacity=".2" />
            <path d="M9 40h242" stroke="#130806" opacity=".2" />
            <path d="M9 52h242" stroke="#130806" opacity=".2" />
            <path d="M9 64h242" stroke="#130806" opacity=".2" />
            <path d="M9 76h242" stroke="#130806" opacity=".2" />
            <path d="M9 88h242" stroke="#130806" opacity=".2" />
            <path d="M9 100h242" stroke="#130806" opacity=".2" />
            <path d="M7 46h246M7 110h246" stroke="#190f0d" strokeWidth="6" />
            <rect x="25" y="10" width="18" height="104" fill={`url(#${id})`} />
            <rect x="217" y="10" width="18" height="104" fill={`url(#${id})`} />
            <rect x="114" y="32" width="32" height="34" rx="5" fill={`url(#${id})`} />
            <path fill="#2b1a0e" d="M130 43q11 0 3 10l2 7h-10l2-7q-9-10 3-10" />
          </svg>
        </>
      );
    case 'print':
      return (
        <>
          <svg viewBox="0 0 249 210">
            <Brass id={id} />
            <g transform="rotate(-4 92 99)">
              <rect x="10" y="7" width="151" height="195" rx="3" fill="#38261a" stroke="#22130e" strokeWidth="4" />
              <rect x="15" y="12" width="141" height="185" fill="#d3bc97" stroke={`url(#${id})`} strokeWidth="7" />
              <image
                href="/covers/mobydick.jpg"
                x="28"
                y="25"
                width="115"
                height="150"
                preserveAspectRatio="xMidYMid slice"
              />
              <text
                x="85"
                y="187"
                textAnchor="middle"
                fill="#312a20"
                fontSize="7"
                letterSpacing="2"
                fontFamily="Georgia,serif"
              >
                AT SEA
              </text>
            </g>
            <g transform="translate(103 92)">
              <rect width="142" height="114" rx="2" fill="#ccb590" stroke={`url(#${id})`} strokeWidth="5" />
              <image
                href="/covers/wuthering.jpg"
                x="11"
                y="11"
                width="120"
                height="92"
                preserveAspectRatio="xMidYMid slice"
              />
              <rect x="5" y="5" width="132" height="104" fill="none" stroke="#684220" strokeWidth="2" />
            </g>
          </svg>
        </>
      );
    case 'badge':
      return (
        <>
          <svg viewBox="0 0 144 60">
            <rect x="2" y="4" width="140" height="52" rx="26" fill="#f7e7c6" />
            <rect x="6" y="8" width="132" height="44" rx="22" stroke="#a04c51" strokeWidth="3" fill="none" />
            <text
              x="72"
              y="40"
              textAnchor="middle"
              fontFamily="Georgia,serif"
              fontStyle="italic"
              fontSize="31"
              fill="#3c261e"
            >
              Reads
            </text>
          </svg>
        </>
      );
    case 'extra_plate':
      return (
        <>
          <svg viewBox="0 0 164 56">
            <Brass id={id} />
            <rect x="1" y="2" width="162" height="52" rx="5" fill={`url(#${id})`} />
            <rect
              x="6"
              y="7"
              width="152"
              height="42"
              fill="#e3bf7b"
              fillOpacity=".76"
              stroke="#62401c"
              strokeWidth="2"
            />
            <circle cx="12" cy="13" r="3" fill="#543618" />
            <circle cx="12" cy="43" r="3" fill="#543618" />
            <circle cx="152" cy="13" r="3" fill="#543618" />
            <circle cx="152" cy="43" r="3" fill="#543618" />
            <text
              x="82"
              y="35"
              textAnchor="middle"
              fontFamily="Georgia,serif"
              fontWeight="bold"
              fontSize="20"
              fill="#40280e"
            >
              EX LIBRIS
            </text>
          </svg>
        </>
      );
    case 'note':
      return (
        <>
          <svg viewBox="0 0 100 100">
            <defs>
              <linearGradient id={`${id}`} x1="0" x2=".9" y2=".55">
                <stop stopColor="#b58341" />
                <stop offset=".28" stopColor="#f4d795" />
                <stop offset=".51" stopColor="#ad8042" />
                <stop offset=".88" stopColor="#fde8ac" />
                <stop offset="1" stopColor="#b68645" />
              </linearGradient>
            </defs>
            <g transform="rotate(-9 50 50)">
              <path d="M10 12H90V91H10Z" fill="#dfd2b1" />
              <path d="M22 36h53M22 48h43M22 60h47" stroke="#846f58" strokeWidth="4" />
              <circle cx="50" cy="14" r="7" fill="#a77d4c" />
            </g>
          </svg>
        </>
      );
    case 'due':
      return (
        <>
          <svg viewBox="0 0 68 86">
            <Brass id={id} />
            <path fill="#ecdfbe" d="M4 2h60v82H4z" />
            <text
              x="34"
              y="18"
              fontFamily="monospace"
              fontSize="10"
              fontWeight="bold"
              textAnchor="middle"
              fill="#49331e"
            >
              DATE DUE
            </text>
            <path d="M9 24h50m-50 10h50m-50 10h50m-50 20h50m-50 10h50" stroke="#93744e" />
            <g transform="rotate(-8 34 53)">
              <rect x="11" y="43" width="46" height="16" fill="#ecdfbe" stroke="#a73935" strokeWidth="2" />
              <text
                x="34"
                y="54"
                fontSize="10"
                fontWeight="bold"
                textAnchor="middle"
                fontFamily="monospace"
                fill="#a73935"
              >
                17 JUN
              </text>
            </g>
          </svg>
        </>
      );
    case 'crest':
      return (
        <>
          <svg viewBox="0 0 56 118">
            <Brass id={id} />
            <path fill="#842441" d="M3 0h50v118L28 95 3 118Z" />
            <path fill="none" stroke="#dcac6a" d="M8 5h40v100L28 88 8 105Z" />
            <circle cx="28" cy="41" r="16" fill={`url(#${id})`} />
            <path fill="#762036" d="m28 27 3 11 10 3-10 3-3 12-3-12-10-3 10-3Z" />
          </svg>
        </>
      );
    case 'sprig':
      return (
        <>
          <svg viewBox="0 0 100 124">
            <defs>
              <linearGradient id={`${id}`} x1="0" x2=".9" y2=".55">
                <stop stopColor="#b58341" />
                <stop offset=".28" stopColor="#f4d795" />
                <stop offset=".51" stopColor="#ad8042" />
                <stop offset=".88" stopColor="#fde8ac" />
                <stop offset="1" stopColor="#b68645" />
              </linearGradient>
            </defs>
            <g transform="rotate(27 49 60)">
              <path d="M47 117Q61 65 46 6" fill="none" stroke="#c1a76d" strokeWidth="2" />
              <path
                d="M0 0Q-28 -4 -32 -28Q-5 -26 0 0"
                transform="translate(49 29) scale(1 1)"
                fill="#687455"
                stroke="#c7bb82"
              />
              <path
                d="M0 0Q-28 -4 -32 -28Q-5 -26 0 0"
                transform="translate(50.308 38) scale(-1 1)"
                fill="#a2a778"
                stroke="#c7bb82"
              />
              <path
                d="M0 0Q-28 -4 -32 -28Q-5 -26 0 0"
                transform="translate(51.473 47) scale(1 1)"
                fill="#88915d"
                stroke="#c7bb82"
              />
              <path
                d="M0 0Q-28 -4 -32 -28Q-5 -26 0 0"
                transform="translate(52.365 56) scale(-1 1)"
                fill="#687455"
                stroke="#c7bb82"
              />
              <path
                d="M0 0Q-28 -4 -32 -28Q-5 -26 0 0"
                transform="translate(52.887 65) scale(1 1)"
                fill="#a2a778"
                stroke="#c7bb82"
              />
              <path
                d="M0 0Q-28 -4 -32 -28Q-5 -26 0 0"
                transform="translate(52.981 74) scale(-1 1)"
                fill="#88915d"
                stroke="#c7bb82"
              />
              <path
                d="M0 0Q-28 -4 -32 -28Q-5 -26 0 0"
                transform="translate(52.637 83) scale(1 1)"
                fill="#687455"
                stroke="#c7bb82"
              />
              <path
                d="M0 0Q-28 -4 -32 -28Q-5 -26 0 0"
                transform="translate(51.892 92) scale(-1 1)"
                fill="#a2a778"
                stroke="#c7bb82"
              />
              <path
                d="M0 0Q-28 -4 -32 -28Q-5 -26 0 0"
                transform="translate(50.829 101) scale(1 1)"
                fill="#88915d"
                stroke="#c7bb82"
              />
            </g>
          </svg>
        </>
      );
    case 'wax':
      return (
        <>
          <svg viewBox="0 0 100 100">
            <defs>
              <linearGradient id={`${id}`} x1="0" x2=".9" y2=".55">
                <stop stopColor="#b58341" />
                <stop offset=".28" stopColor="#f4d795" />
                <stop offset=".51" stopColor="#ad8042" />
                <stop offset=".88" stopColor="#fde8ac" />
                <stop offset="1" stopColor="#b68645" />
              </linearGradient>
            </defs>
            <defs>
              <radialGradient id={`w${id}`} cx=".43" cy=".35">
                <stop stopColor="#bd4e48" />
                <stop offset=".69" stopColor="#8e242a" />
                <stop offset=".82" stopColor="#d85847" />
                <stop offset="1" stopColor="#561216" />
              </radialGradient>
            </defs>
            <path
              fill={`url(#w${id})`}
              stroke="#932b23"
              d="M46 4Q62-2 71 10T91 31Q100 44 94 56T83 78Q73 94 59 93T32 94Q10 86 9 70T4 48Q3 24 17 17T46 4"
            />
            <circle cx="50" cy="50" r="34" fill="#80162059" stroke="#63151a" strokeWidth="3" />
            <circle cx="50" cy="49" r="32" stroke="#ed8364" fill="none" strokeOpacity=".65" />
            <g transform="rotate(26 50 50)" fill="#db6857" stroke="#71151d" strokeWidth="1.4">
              <path d="M49 76V22h2v54zm1-41q-12-10 1-15 8 9-1 15M49 46Q38 46 36 32 49 37 49 46M51 51Q53 38 66 36 64 48 51 51M50 59Q32 60 31 44 45 48 50 59M50 64Q53 49 69 48 66 63 50 64M49 69Q39 71 36 60 45 61 49 69" />
            </g>
          </svg>
        </>
      );
    case 'folio_seal':
      return (
        <>
          <svg viewBox="-3 -3 106 106">
            <g stroke="#f7e9ce" strokeWidth="8" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="50" cy="50" r="44" fill="#853437" />
              <circle cx="50" cy="50" r="36" fill="#99383e" />
              <text
                x="48"
                y="69"
                textAnchor="middle"
                fill="#eed4ab"
                fontFamily="Georgia"
                fontStyle="italic"
                fontSize="65"
              >
                f
              </text>
            </g>
            <circle cx="50" cy="50" r="44" fill="#853437" />
            <circle cx="50" cy="50" r="36" stroke="#df8b77" strokeWidth="3" fill="#99383e" />
            <text
              x="48"
              y="69"
              textAnchor="middle"
              fill="#eed4ab"
              fontFamily="Georgia"
              fontStyle="italic"
              fontSize="65"
            >
              f
            </text>
          </svg>
        </>
      );
    case 'moon':
      return (
        <>
          <svg viewBox="0 0 100 100">
            <defs>
              <linearGradient id={`${id}`} x1="0" x2=".9" y2=".55">
                <stop stopColor="#b58341" />
                <stop offset=".28" stopColor="#f4d795" />
                <stop offset=".51" stopColor="#ad8042" />
                <stop offset=".88" stopColor="#fde8ac" />
                <stop offset="1" stopColor="#b68645" />
              </linearGradient>
            </defs>
            <g transform="rotate(-20 42 49)">
              <path d="M59 16A34 34 0 1 0 72 76Q31 77 40 39Q43 25 59 16Z" fill={`url(#${id})`} />
              <path
                d="M54 18C13 29 14 83 68 77M50 21Q27 33 32 54M32 58Q37 74 60 77"
                stroke="#62451a"
                fill="none"
                opacity=".6"
                strokeWidth=".7"
              />
              <path d="M50 20Q17 38 33 66" stroke="#fff1bd" fill="none" strokeWidth=".9" />
              <g fill="#785621" opacity=".55">
                <circle cx="42" cy="24" r="0.33" />
                <circle cx="40.909" cy="24.084" r="0.5" />
                <circle cx="39.659" cy="24.337" r="0.67" />
                <circle cx="38.259" cy="24.758" r="0.33" />
                <circle cx="36.724" cy="25.342" r="0.5" />
                <circle cx="35.068" cy="26.085" r="0.67" />
                <circle cx="33.307" cy="26.984" r="0.33" />
                <circle cx="31.460" cy="28.030" r="0.5" />
                <circle cx="34.529" cy="29.218" r="0.67" />
                <circle cx="33.081" cy="30.537" r="0.33" />
                <circle cx="31.574" cy="31.980" r="0.5" />
                <circle cx="30.029" cy="33.536" r="0.67" />
                <circle cx="28.467" cy="35.194" r="0.33" />
                <circle cx="26.911" cy="36.942" r="0.5" />
                <circle cx="25.384" cy="38.769" r="0.67" />
                <circle cx="23.910" cy="40.660" r="0.33" />
                <circle cx="30.307" cy="42.603" r="0.5" />
                <circle cx="29.132" cy="44.584" r="0.67" />
                <circle cx="28.024" cy="46.589" r="0.33" />
                <circle cx="27.004" cy="48.604" r="0.5" />
                <circle cx="26.095" cy="50.615" r="0.67" />
                <circle cx="25.316" cy="52.608" r="0.33" />
                <circle cx="24.687" cy="54.568" r="0.5" />
                <circle cx="24.226" cy="56.481" r="0.67" />
                <circle cx="31.169" cy="58.335" r="0.33" />
                <circle cx="30.778" cy="60.116" r="0.5" />
                <circle cx="30.550" cy="61.811" r="0.67" />
                <circle cx="30.500" cy="63.409" r="0.33" />
                <circle cx="30.638" cy="64.899" r="0.5" />
                <circle cx="30.975" cy="66.269" r="0.67" />
                <circle cx="31.518" cy="67.510" r="0.33" />
                <circle cx="32.270" cy="68.614" r="0.5" />
                <circle cx="36.741" cy="69.573" r="0.67" />
                <circle cx="37.303" cy="70.379" r="0.33" />
                <circle cx="38.055" cy="71.027" r="0.5" />
                <circle cx="38.996" cy="71.513" r="0.67" />
                <circle cx="40.122" cy="71.834" r="0.33" />
              </g>
            </g>
            <path
              transform="translate(67 35) scale(1)"
              d="M0 -15Q1 -1 10 0Q1 1 0 15Q-1 1 -10 0Q-1 -1 0 -15"
              fill="#f5d590"
            />
            <path
              transform="translate(84 54) scale(0.5)"
              d="M0 -15Q1 -1 10 0Q1 1 0 15Q-1 1 -10 0Q-1 -1 0 -15"
              fill="#f5d590"
            />
            <path
              transform="translate(84 13) scale(0.3)"
              d="M0 -15Q1 -1 10 0Q1 1 0 15Q-1 1 -10 0Q-1 -1 0 -15"
              fill="#f5d590"
            />
            <path
              transform="translate(20 73) scale(0.4)"
              d="M0 -15Q1 -1 10 0Q1 1 0 15Q-1 1 -10 0Q-1 -1 0 -15"
              fill="#f5d590"
            />
            <path
              transform="translate(29 14) scale(0.3)"
              d="M0 -15Q1 -1 10 0Q1 1 0 15Q-1 1 -10 0Q-1 -1 0 -15"
              fill="#f5d590"
            />
            <path
              d="M10 40q0-18 19-19M54 92Q87 85 94 58"
              stroke="#dfbd80"
              strokeDasharray="1 4"
              opacity=".6"
              fill="none"
            />
            <g fill="#f5dc9f">
              <circle cx="62" cy="58" r="1.2" />
              <circle cx="90" cy="27" r="1" />
              <circle cx="14" cy="25" r="1" />
            </g>
          </svg>
        </>
      );
    case 'moth':
      return (
        <>
          <svg viewBox="-3 -3 106 106">
            <defs>
              <linearGradient id={`wing${id}`} x2=".2" y2="1">
                <stop stopColor="#f6d997" />
                <stop offset=".46" stopColor="#c48544" />
                <stop offset=".82" stopColor="#edbd71" />
                <stop offset="1" stopColor="#b56737" />
              </linearGradient>
            </defs>
            <g stroke="#f7e9ce" strokeWidth="8" strokeLinecap="round" strokeLinejoin="round">
              <g>
                <path
                  fill={`url(#wing${id})`}
                  d="M48 50Q40 26 6 17Q0 45 19 54Q12 82 36 79L50 58L64 79Q88 82 81 54Q100 45 94 17Q60 26 52 50Z"
                />
                <path
                  d="M6 19L47 57L19 52M94 19L53 57L81 52M32 77L48 55L68 77M50 46Q48 27 39 24M50 46Q52 27 61 24"
                  fill="none"
                />
                <ellipse cx="50" cy="54" rx="4" ry="19" fill="#453021" />
                <g fill="#f2dbb4">
                  <circle cx="24" cy="38" r="6" />
                  <circle cx="76" cy="38" r="6" />
                  <circle cx="29" cy="66" r="4" />
                  <circle cx="71" cy="66" r="4" />
                </g>
              </g>
            </g>
            <g stroke="#4c2f25" strokeWidth="2">
              <path
                fill={`url(#wing${id})`}
                d="M48 50Q40 26 6 17Q0 45 19 54Q12 82 36 79L50 58L64 79Q88 82 81 54Q100 45 94 17Q60 26 52 50Z"
              />
              <path
                d="M6 19L47 57L19 52M94 19L53 57L81 52M32 77L48 55L68 77M50 46Q48 27 39 24M50 46Q52 27 61 24"
                fill="none"
              />
              <ellipse cx="50" cy="54" rx="4" ry="19" fill="#453021" />
              <g fill="#f2dbb4">
                <circle cx="24" cy="38" r="6" />
                <circle cx="76" cy="38" r="6" />
                <circle cx="29" cy="66" r="4" />
                <circle cx="71" cy="66" r="4" />
              </g>
            </g>
          </svg>
        </>
      );
    case 'poppy':
      return (
        <>
          <svg viewBox="-3 -3 106 106">
            <g stroke="#f7e9ce" strokeWidth="8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M49 45L37 95" />
              <path fill="#4b6446" d="M40 85Q40 66 76 58Q61 82 40 85M43 74Q15 74 13 55Q36 51 43 74" />
              <g fill="#ae3742">
                <ellipse cx="50" cy="24" rx="17" ry="21" transform="rotate(0 50 40)" />
                <ellipse cx="50" cy="24" rx="17" ry="21" transform="rotate(72 50 40)" />
                <ellipse cx="50" cy="24" rx="17" ry="21" transform="rotate(144 50 40)" />
                <ellipse cx="50" cy="24" rx="17" ry="21" transform="rotate(216 50 40)" />
                <ellipse cx="50" cy="24" rx="17" ry="21" transform="rotate(288 50 40)" />
              </g>
              <circle cx="50" cy="40" r="11" fill="#3a2926" />
            </g>
            <path stroke="#546641" d="M49 45L37 95" strokeWidth="6" />
            <path fill="#4b6446" d="M40 85Q40 66 76 58Q61 82 40 85M43 74Q15 74 13 55Q36 51 43 74" />
            <g fill="#ae3742" stroke="#572a24" strokeWidth="1.8">
              <ellipse cx="50" cy="24" rx="17" ry="21" transform="rotate(0 50 40)" />
              <ellipse cx="50" cy="24" rx="17" ry="21" transform="rotate(72 50 40)" />
              <ellipse cx="50" cy="24" rx="17" ry="21" transform="rotate(144 50 40)" />
              <ellipse cx="50" cy="24" rx="17" ry="21" transform="rotate(216 50 40)" />
              <ellipse cx="50" cy="24" rx="17" ry="21" transform="rotate(288 50 40)" />
            </g>
            <circle cx="50" cy="40" r="11" fill="#3a2926" stroke="#e5ba71" strokeWidth="4" />
          </svg>
        </>
      );
    case 'star':
      return (
        <>
          <svg viewBox="-3 -3 75 75">
            <g stroke="#f7e9ce" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round">
              <path fill="#dfa94f" d="m34 3 7 21 23 1-18 14 6 22-18-13-20 13 7-22L4 25l22-1Z" />
              <path fill="#ffdf8d" d="M34 3v31l7-10M4 25l30 9-8-10M14 61l20-27-13 5M52 61 34 34v14M64 25l-30 9 12 5" />
            </g>
            <path fill="#dfa94f" d="m34 3 7 21 23 1-18 14 6 22-18-13-20 13 7-22L4 25l22-1Z" />
            <path fill="#ffdf8d" d="M34 3v31l7-10M4 25l30 9-8-10M14 61l20-27-13 5M52 61 34 34v14M64 25l-30 9 12 5" />
          </svg>
        </>
      );
    case 'celestial':
      return (
        <>
          <svg viewBox="-3 -3 106 106">
            <g stroke="#f7e9ce" strokeWidth="8" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="50" cy="50" r="41" fill="#34353e" />
              <path
                fill="#ecc884"
                d="M50 5L57 34L76 24L66 43L95 50L66 57L76 76L57 66L50 95L43 66L24 76L34 57L5 50L34 43L24 24L43 34Z"
              />
              <circle cx="50" cy="50" r="10" fill="#83463b" />
            </g>
            <circle cx="50" cy="50" r="41" fill="#34353e" stroke="#f8d08a" strokeWidth="3" />
            <path
              fill="#ecc884"
              d="M50 5L57 34L76 24L66 43L95 50L66 57L76 76L57 66L50 95L43 66L24 76L34 57L5 50L34 43L24 24L43 34Z"
            />
            <circle cx="50" cy="50" r="10" fill="#83463b" />
          </svg>
        </>
      );
    case 'cat_sticker':
      return (
        <>
          <svg viewBox="-3 -3 75 75">
            <g stroke="#f7e9ce" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round">
              <path
                fill="#171614"
                d="m11 7 14 9h13L51 6l-1 23-7 8 6 17q11 1 7-16-1-6 5-3 9 22-8 26H12q-3-6 4-8l4-15-9-11Z"
              />
              <path fill="#f4cf63" d="M17 24q7-3 10 3-6 4-10-3 M35 27q3-6 10-3-4 7-10 3" />
              <path d="m23 41 8 4 8-4v9l-8-4-8 4Z" fill="#b65467" />
            </g>
            <path
              fill="#171614"
              d="m11 7 14 9h13L51 6l-1 23-7 8 6 17q11 1 7-16-1-6 5-3 9 22-8 26H12q-3-6 4-8l4-15-9-11Z"
            />
            <path fill="#f4cf63" d="M17 24q7-3 10 3-6 4-10-3 M35 27q3-6 10-3-4 7-10 3" />
            <path d="m23 41 8 4 8-4v9l-8-4-8 4Z" fill="#b65467" />
          </svg>
        </>
      );
    case 'cup_sticker':
      return (
        <>
          <svg viewBox="-3 -3 75 75">
            <g stroke="#f7e9ce" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round">
              <path fill="#db9b84" d="M8 24h41v7q17-5 15 10-1 11-17 11L39 60H17L8 49Z" />
              <path d="M49 37q10-3 8 3-2 6-9 5Z" fill="#502923" />
              <ellipse cx="29" cy="25" rx="21" ry="6" fill="#643622" />
              <path d="M20 15Q28 12 22 5M33 15Q41 11 35 4" fill="none" />
            </g>
            <path fill="#db9b84" d="M8 24h41v7q17-5 15 10-1 11-17 11L39 60H17L8 49Z" />
            <path d="M49 37q10-3 8 3-2 6-9 5Z" fill="#502923" />
            <ellipse cx="29" cy="25" rx="21" ry="6" fill="#643622" />
            <path d="M20 15Q28 12 22 5M33 15Q41 11 35 4" stroke="#f4e5d9" strokeWidth="3" fill="none" />
          </svg>
        </>
      );
  }
});

export function RoomPiece({ piece: o, at, selected }: { piece: Piece; at: Point; selected: boolean }) {
  const prop = o.type in props;
  const [label, width] = decor[o.type];
  return (
    <button
      data-kind="object"
      data-id={o.id}
      aria-label={label}
      className={`piece ${prop ? 'prop' : ''} ${o.type === 'lamp' ? 'lampArt' : o.type} ${o.variant ?? ''} ${selected ? 'selected' : ''}`}
      style={{
        left: at.x,
        top: at.y - (prop ? 6 : 0),
        width: width ?? undefined,
        transform: `translate(-50%,${prop ? '-100%' : '-50%'}) rotate(${o.angle}deg) scale(${o.scale})`
      }}
    >
      {o.type === 'badge' || o.type === 'extra_plate' ? (
        o.text
      ) : o.type === 'note' ? (
        <>
          <b>“{o.text}”</b>
          <small>{o.by}</small>
        </>
      ) : o.type === 'due' ? (
        <>
          LIBRARY
          <br />
          DATE DUE<b>17 JUN 1948</b>26 NOV 1949
        </>
      ) : (
        <DecorArt type={o.type} />
      )}
    </button>
  );
}

type Lights = Pick<Cord, 'color' | 'power' | 'sag'> & { a: Point; b: Point; id?: string; selected?: boolean };
export function Festoon({ a, b, color, power, sag, id, selected }: Lights) {
  if (a.x > b.x) [a, b] = [b, a];
  const dx = b.x - a.x,
    dy = b.y - a.y;
  const count = Math.min(95, Math.max(4, Math.round(Math.hypot(dx, dy) / 29)));
  const at = (t: number) => dy * t + (sag * (Math.cosh(1.1) - Math.cosh(2.2 * t - 1.1))) / (Math.cosh(1.1) - 1);
  const path = 'M0 0' + Array.from({ length: 48 }, (_, i) => ` L${(dx * (i + 1)) / 48} ${at((i + 1) / 48)}`).join('');
  return (
    <svg
      className="string"
      data-kind={id && 'string'}
      data-id={id}
      fill="none"
      style={{ left: a.x, top: a.y, '--bulb': color, width: Math.max(dx, 1), height: 1 } as CSSProperties}
    >
      <path className="cord" d={path} stroke="transparent" strokeWidth="20" />
      <path d={path} stroke={selected ? '#ff97c4' : '#302113'} strokeWidth="2.8" />
      <path d={path} stroke="#c19c67" strokeWidth=".9" />
      {[0, 1].map((i) => (
        <circle key={i} cx={dx * i} cy={dy * i} r="4.8" fill="#b99251" stroke="#392813" />
      ))}
      <g opacity={power / 100}>
        {Array.from({ length: count }, (_, i) => {
          const t = (i + 0.5) / count;
          return (
            <g key={i} transform={`translate(${dx * t} ${at(t)}) rotate(${15 * Math.sin(i * 9)})`}>
              <path d="M0 0v6" stroke="#806038" strokeWidth="3" />
              <ellipse className="bulb" cy="8" rx="3" ry="4.3" />
            </g>
          );
        })}
      </g>
    </svg>
  );
}
