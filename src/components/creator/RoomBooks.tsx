import { useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react';
import { BookmarkSimple } from '@phosphor-icons/react';
import { binding, isStandInJacket } from '../../cover';
import { projection, type Edition, type Slot } from '../../lib/roomPacking';

export const vars = (style: CSSProperties & Record<`--${string}`, string | number>) => style;
export function cloth(b: Edition, height = b.h) {
  const [color] = binding(b.book.spine_color, b.book.spine_dark);
  const rgb = parseInt(color.slice(1), 16);
  const light = (rgb >> 16) * 0.299 + ((rgb >> 8) & 255) * 0.587 + (rgb & 255) * 0.114 > 162;
  return vars({
    '--binding': color,
    '--gilt': light ? '#41250e' : '#e6c28a',
    '--size': height * 0.115 + 'px',
    '--byline': height * 0.035 + 'px',
    '--badge': Math.min(21, height * 0.103) + 'px'
  });
}

function cover(b: Edition) {
  const { id, title, cover_url } = b.book;
  return !isStandInJacket(id, title, cover_url) &&
    /^\/(?:data\/)?covers\/[\w.-]+$/i.test(cover_url) &&
    !cover_url.includes('..')
    ? cover_url
    : '';
}

export function Jacket({ b }: { b: Edition }) {
  const [failed, setFailed] = useState('');
  const src = cover(b);
  return (
    <span className="jacket">
      {src && src !== failed ? (
        <img alt="" draggable={false} src={src} onError={() => setFailed(src)} />
      ) : (
        <span className="clothbound">
          <svg viewBox="0 0 160 240" fill="none" stroke="currentColor">
            <g transform="translate(83 79)">
              {Array.from({ length: 16 }, (_, i) => (
                <ellipse key={i} rx="10" ry="41" transform={`rotate(${i * 11.25})`} opacity=".72" />
              ))}
              <circle r="48" />
              <circle r="51" />
            </g>
          </svg>
        </span>
      )}
      <span className="coverType">
        <b>{b.book.title}</b>
        <small>{b.book.author}</small>
      </span>
    </span>
  );
}

const tooling = {
  raised_hub: 'raised',
  pasted_label: 'labelled',
  modern_cloth: 'editorial',
  ornamental: 'folio-edition',
  chapbook: 'poetry'
};

export function Device({ design = 'folio-edition' }: { design?: string }) {
  return (
    <svg className="device" viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
      {design === 'raised' && (
        <>
          <path d="M1 16h9m12 0h9M8 16q-5-8 1-7c3 1 3 4 7 7 4-3 4-6 7-7q6-1 1 7M7 16q3 9 9 0 6 9 9 0M16 16q-6-6 0-13 6 7 0 13Zm0 3-2 4 2 4 2-4Z" />
        </>
      )}
      {design === 'labelled' && (
        <>
          <path d="M4 26Q18 21 25 4M10 23Q1 21 3 13q9 1 7 10Zm7-7q-7-5-3-12 7 5 3 12Zm3-4q1-10 9-9-1 8-9 9Zm-6 9q6-6 15-2-6 6-15 2Z" />
        </>
      )}
      {design === 'editorial' && (
        <>
          <path d="M8 25h10m-7 0V7H8m3 0h12v5m-12 4h9m0-3v6M5 29h22" />
          <path d="M14 7v18" strokeWidth="2.2" />
        </>
      )}
      {design === 'folio-edition' && (
        <>
          <circle cx="16" cy="16" r="13.5" />
          <circle cx="16" cy="16" r="11" strokeDasharray="1 2" />
          <path d="m16 2 2.5 11.5L30 16l-11.5 2.5L16 30l-2.5-11.5L2 16l11.5-2.5Z" fill="currentColor" />
          <path d="M8 8l4 4m8 8 4 4M8 24l4-4m8-8 4-4" />
        </>
      )}
    </svg>
  );
}

export function Spine({ b }: { b: Edition }) {
  const design = tooling[b.style];
  return (
    <span className={'spine roundback ' + design}>
      <i className="cap-fold head" />
      <i className="cap-fold tail" />
      {design === 'raised' && [4.6, 15.5, 79, 92.5].map((y) => <i key={y} className="hub" style={{ top: y + '%' }} />)}
      {design === 'labelled' && <i className="ticket" />}
      {['raised', 'labelled'].includes(design) && <i className="fleur" />}
      {['editorial', 'poetry'].includes(design) && <i className="rule" />}
      {design !== 'poetry' && <Device design={design} />}
      {['raised', 'folio-edition'].includes(design) && (
        <span className="surname">
          <span>{b.book.author.split(' ').at(-1)}</span>
        </span>
      )}
      <span className="imprint">
        <span>{b.book.title}</span>
      </span>
    </span>
  );
}

// Measure natural advances after the font swap. Reduce font size only, keeping
// letterforms, tooling and the two boards on the same uniform scale.
export function useFitType(ref: RefObject<HTMLElement | null>, revision: unknown) {
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const fit = () => {
      const runs = Array.from(root.querySelectorAll<HTMLElement>('.imprint>span,.surname>span,.coverType b'));
      for (const el of runs) el.style.removeProperty('--fit');
      const fits = runs.map((el) => {
        const box = el.parentElement!;
        if (el.tagName === 'B')
          return Math.min(
            1,
            (box.clientWidth * 0.92 - 1) / Math.max(1, el.offsetWidth),
            (box.clientHeight * 0.52) / Math.max(1, el.offsetHeight)
          );
        const flat = box.closest('.stack');
        const vertical = !flat && box.classList.contains('imprint');
        const available = vertical ? box.clientHeight : box.clientWidth * (flat ? 0.68 : 1);
        return Math.min(1, (available - 2) / Math.max(1, vertical ? el.offsetHeight : el.scrollWidth));
      });
      runs.forEach((el, i) => {
        if (fits[i] < 1) el.style.setProperty('--fit', String(Math.max(0.01, fits[i])));
      });
    };
    fit();
    document.fonts.addEventListener('loadingdone', fit);
    window.addEventListener('resize', fit);
    return () => {
      document.fonts.removeEventListener('loadingdone', fit);
      window.removeEventListener('resize', fit);
    };
  }, [ref, revision]);
}

export function StackMaterials() {
  return (
    <svg width="0" height="0" style={{ position: 'absolute' }}>
      <defs>
        <linearGradient id="fc-top-sheen" x2="0" y2="1">
          <stop stopColor="#130604" stopOpacity=".36" />
          <stop offset=".16" stopColor="#fff3d1" stopOpacity=".23" />
          <stop offset=".76" stopColor="#f7ce92" stopOpacity=".08" />
          <stop offset=".85" stopColor="#080301" stopOpacity=".37" />
          <stop offset="1" stopColor="#fee6bd" stopOpacity=".34" />
        </linearGradient>
        <linearGradient id="fc-sheets">
          <stop stopColor="#724427" />
          <stop offset=".22" stopColor="#d6bb90" />
          <stop offset=".62" stopColor="#f1dfbb" />
          <stop offset="1" stopColor="#c8ac81" />
        </linearGradient>
        <linearGradient id="fc-square-shade" x2="0" y2="1">
          <stop stopColor="#341a07" stopOpacity=".8" />
          <stop offset=".13" stopColor="#633d19" stopOpacity=".14" />
          <stop offset=".46" stopColor="#ffeccb" stopOpacity=".08" />
          <stop offset=".9" stopColor="#391e09" stopOpacity=".08" />
          <stop offset="1" stopColor="#391b0b" stopOpacity=".64" />
        </linearGradient>
        <pattern id="fc-leaf-grain" width="16" height="6" patternUnits="userSpaceOnUse">
          <path d="M0 .4H16M0 2.8H16M0 4.8H16" stroke="#765331" strokeOpacity=".34" strokeWidth=".45" />
          <path d="M0 .9H16M0 2H16M0 4H16M0 5.6H16" stroke="#fff0cc" strokeOpacity=".53" strokeWidth=".44" />
        </pattern>
        <pattern id="fc-woven-silk" width="3" height="3" patternUnits="userSpaceOnUse">
          <path d="M0 2.7 3 1.1" stroke="#f3c780" strokeWidth="1.1" />
        </pattern>
        <linearGradient id="fc-stack-contact">
          <stop stopColor="#140803" stopOpacity="0" />
          <stop offset="1" stopColor="#140803" stopOpacity=".86" />
        </linearGradient>
      </defs>
    </svg>
  );
}

function FlatBook({ b, p }: { b: Edition; p: Slot }) {
  const { dx, dy } = projection,
    L = p.length,
    T = b.w,
    rim = 2.8,
    leaf = dx - 1.5,
    depth = T - 2 * rim;
  const design = tooling[b.style],
    above = p.above;
  const shade = above ? Math.min(3, above.start, L - above.start - above.length) : 0;
  const surname = b.book.author.split(' ').at(-1) ?? '';
  const credit = design === 'raised' && T >= 39 && L >= 180 && b.book.title.length <= 16 && surname.length <= 12;
  const src = cover(b);
  return (
    <>
      <svg className="shell" viewBox={`0 ${-dy} ${L + dx} ${T + dy}`} fill="var(--binding)">
        <path d={`M0 0 ${dx} ${-dy}H${L + dx}l-1.5 ${(dy * 1.5) / dx}v${T}L${L} ${T}H2Q0 ${T} 0 ${T - 2}Z`} />
        <g className="board" transform={`matrix(1 0 ${-dx / dy} 1 0 0)`}>
          <rect y={`${-dy}`} width={`${L}`} height={`${dy}`} />{' '}
          {src && (
            <image
              href={src}
              x="0"
              y={-L * 1.5}
              width={L}
              height={L * 1.5}
              transform={'scale(1 ' + dy / (L * 1.5) + ')'}
              opacity=".32"
            />
          )}
          <rect y={`${-dy}`} width={`${L}`} height={`${dy}`} fill="url(#fc-top-sheen)" />
          <rect
            x="6"
            y="-8.3"
            width={`${L - 12}`}
            height="5.9"
            fill="none"
            stroke="#230d05"
            strokeWidth=".65"
            opacity=".48"
          />
          <path d={`M6 -2H${L - 6}`} stroke="#ffe1b3" strokeWidth=".35" opacity=".57" />
          {above && (
            <g transform={`translate(${above.start} ${-dy})`}>
              <rect x={`${-shade}`} width={`${shade}`} height={`${dy}`} fill="url(#fc-stack-contact)" />
              <rect width={`${above.length}`} height={`${dy}`} fill="#120703" opacity=".8" />
              <rect
                transform={`translate(${above.length + shade} 0) scale(-1 1)`}
                width={`${shade}`}
                height={`${dy}`}
                fill="url(#fc-stack-contact)"
              />
            </g>
          )}
        </g>
        <g className="edge" transform={`matrix(1 ${-dy / dx} 0 1 ${L} 0)`}>
          <rect x="-.5" width={`${dx + 0.5}`} height={`${rim}`} />
          <rect x="-.5" y={`${T - rim}`} width={`${dx + 0.5}`} height={`${rim}`} />
          <path d={`M0 .45H${dx}M0 ${T - rim + 0.4}H${dx}`} stroke="#ffe0ac" strokeOpacity=".42" strokeWidth=".65" />
          <path
            d={`M0 ${rim - 0.35}H${dx}M0 ${T - 0.35}H${dx}`}
            stroke="#1d0803"
            strokeOpacity=".67"
            strokeWidth=".7"
          />
          {['sheets', 'leaf-grain', 'square-shade'].map((id) => (
            <rect
              key={id}
              className={`${id}`}
              x="-.5"
              y={`${rim}`}
              width={`${leaf + 0.5}`}
              height={`${depth}`}
              fill={`url(#fc-${id})`}
            />
          ))}
          <path
            d={`M0 ${rim}q${Math.min(3, depth * 0.18)} ${depth * 0.09} 0 ${depth * 0.25}`}
            fill="none"
            stroke="#43220e"
            strokeWidth=".65"
            opacity=".55"
          />
          <rect y={`${rim + 0.4}`} width="2.25" height={`${depth - 0.8}`} rx=".85" fill="#813544" />
          <rect y={`${rim + 0.4}`} width="2.25" height={`${depth - 0.8}`} rx=".85" fill="url(#fc-woven-silk)" />
        </g>
      </svg>
      <span className={`spine ${design}${credit ? ' credited' : ''}`}>
        {design === 'labelled' && <i className="ticket" />}
        <i className="tool" />
        <i className="tool" />
        <span className="imprint">
          <span>{b.book.title}</span>
        </span>
        {credit && <span className="credit">{surname}</span>}
        {above && (
          <span className="casting" style={vars({ '--start': above.start + 'px', '--span': above.length + 'px' })} />
        )}
      </span>
    </>
  );
}

export function Volume({ b, p, active, selected }: { b: Edition; p: Slot; active: boolean; selected: boolean }) {
  const flat = b.pose === 'stack',
    face = b.pose === 'face';
  const pose = flat
    ? 'stack' + (p.level ? '' : ' grounded')
    : p.angle
      ? 'lean ' + (p.angle > 0 ? 'right' : 'left')
      : face
        ? 'face'
        : 'upright';
  const w = flat ? p.length + projection.dx : b.w,
    h = flat ? b.w : b.h;
  return (
    <>
      {p.stop != null && (
        <i className="book-stop" style={{ left: p.stop, height: b.h * Math.cos(Math.PI / 20) * p.k + 2 }} />
      )}
      <button
        className={`volume ${pose}${active ? ' active' : ''}${selected ? ' selected' : ''}`}
        data-id={b.book.id}
        data-kind="book"
        title={b.book.title + ' · ' + b.book.author}
        aria-label={b.book.title}
        style={vars({
          ...cloth(b),
          '--h': h + 'px',
          '--w': w + 'px',
          '--lift': p.lift + 'px',
          '--x': p.left + 'px',
          scale: p.k,
          '--lean': p.angle + 'deg',
          '--dx': '16px',
          '--dy': '10px',
          '--layer': p.level + 2,
          '--drop': p.lift / p.k + 'px'
        })}
      >
        <span className="binding">
          {face ? (
            <>
              <span className="paper" />
              <Jacket b={b} />
            </>
          ) : flat ? (
            <FlatBook b={b} p={p} />
          ) : (
            <Spine b={b} />
          )}
          {b.ribbon && <span className="ribbon" />}
          {active && (
            <span className="status">
              <BookmarkSimple size={11} weight="fill" />
              <span className="progress" style={vars({ '--pct': b.book.reading_progress + '%' })} />
              {b.book.reading_progress}%
            </span>
          )}
        </span>
      </button>
    </>
  );
}
