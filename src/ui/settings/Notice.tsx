import type { Notice } from './state';

export function NoticeView({ n, id }: { n: Notice | null; id: string }) {
  // Always mounted so screen readers announce changes; tone drives colour and an explicit word.
  return (
    <div id={id} class="notice-slot" role={n?.tone === 'bad' ? 'alert' : 'status'} aria-live={n?.tone === 'bad' ? 'assertive' : 'polite'}>
      {n && (
        <div class={`notice ${n.tone}`} data-tone={n.tone}>
          <strong>{n.title}</strong>
          {n.body && <p>{n.body}</p>}
        </div>
      )}
    </div>
  );
}
