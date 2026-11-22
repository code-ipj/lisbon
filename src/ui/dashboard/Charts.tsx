import { useEffect, useRef } from 'preact/hooks';
import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import type { TimelineBucket } from '../../core/stats/stats';
import { msToHours } from '../format';

const css = (name: string): string => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** Re-run `build` when the theme changes (data-theme attribute or system preference) or the window resizes. */
function useThemeRedraw(build: () => (() => void) | void, deps: unknown[]) {
  useEffect(() => {
    let cleanup = build();
    const rebuild = () => {
      cleanup?.();
      cleanup = build();
    };
    const mo = new MutationObserver(rebuild);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    mq?.addEventListener?.('change', rebuild);
    let t: ReturnType<typeof setTimeout> | undefined;
    const onResize = () => {
      clearTimeout(t);
      t = setTimeout(rebuild, 150);
    };
    window.addEventListener('resize', onResize);
    return () => {
      clearTimeout(t);
      window.removeEventListener('resize', onResize);
      mo.disconnect();
      mq?.removeEventListener?.('change', rebuild);
      cleanup?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

const shorten = (d: string): string => (d.length > 18 ? d.slice(0, 17) + '\u2026' : d);

function baseAxes(extra: uPlot.Axis = {}): uPlot.Axis {
  const text = css('--muted');
  return { stroke: text, grid: { stroke: css('--chart-grid'), width: 1 }, ticks: { stroke: css('--chart-grid'), width: 1 }, ...extra };
}

export interface BarItem { label: string; ms: number }

/** Horizontal categories, hours on y. The chart only rebuilds when labels or rounded values change (no flicker on refresh). */
export function BarChart({ items, ariaLabel }: { items: BarItem[]; ariaLabel: string }) {
  const el = useRef<HTMLDivElement>(null);
  const signature = items.map((r) => `${r.label}\u0000${msToHours(r.ms)}`).join('\u0001');
  useThemeRedraw(() => {
    if (!el.current || items.length === 0) return;
    const rows = items;
    const width = Math.max(320, el.current.clientWidth || 600);
    const xs = rows.map((_, i) => i);
    const ys = rows.map((r) => msToHours(r.ms));
    const color = css('--chart-1');
    const plot = new uPlot(
      {
        width, height: 290, legend: { show: false }, cursor: { show: false },
        scales: { x: { time: false, range: [-0.6, rows.length - 0.4] }, y: { range: (_u, _min, max) => [0, max * 1.1 || 1] } },
        axes: [
          baseAxes({ splits: () => xs, values: (_u, s) => s.map((i) => shorten(rows[i]?.label ?? '')), gap: 6, rotate: -40, size: 90 }),
          baseAxes({ label: 'hours', labelFont: '12px system-ui', values: (_u, s) => s.map((v) => String(v)) }),
        ],
        series: [{}, { label: 'Hours', stroke: color, fill: color + 'cc', paths: uPlot.paths.bars!({ size: [0.6, 64] }), points: { show: false } }],
      },
      [xs, ys],
      el.current,
    );
    return () => plot.destroy();
  }, [signature]);
  return <div ref={el} class="chart" role="img" aria-label={ariaLabel} />;
}

export function TimelineChart({ buckets, bucket }: { buckets: TimelineBucket[]; bucket: 'hour' | 'day' }) {
  const el = useRef<HTMLDivElement>(null);
  const signature = `${bucket}:` + buckets.map((b) => `${b.start}:${Math.round(b.ms / 6000)}`).join(',');
  useThemeRedraw(() => {
    if (!el.current || buckets.length === 0) return;
    const width = Math.max(320, el.current.clientWidth || 600);
    const xs = buckets.map((b) => b.start / 1000);
    // null (not 0) so empty buckets draw nothing instead of a hairline
    const ys = buckets.map((b) => (b.ms > 0 ? Math.round((b.ms / 60_000) * 10) / 10 : null));
    const color = css('--chart-1');
    const plot = new uPlot(
      {
        width, height: 240, legend: { show: false }, cursor: { show: false },
        scales: { x: { time: true }, y: { range: (_u, _min, max) => [0, Math.max(max * 1.1, 1)] } },
        axes: [baseAxes(), baseAxes({ label: 'minutes', labelFont: '12px system-ui' })],
        series: [
          {},
          {
            label: 'Minutes', stroke: color, fill: color + 'cc',
            paths: uPlot.paths.bars!({ size: [bucket === 'hour' ? 0.8 : 0.7, 64] }), points: { show: false },
          },
        ],
      },
      [xs, ys],
      el.current,
    );
    return () => plot.destroy();
  }, [signature]);
  return <div ref={el} class="chart" role="img" aria-label={`Timeline of minutes per ${bucket}`} />;
}
