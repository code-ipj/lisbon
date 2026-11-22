import type { ConnectionStatus } from '../core/store/types';

export const TOKEN_COMMAND = 'lisbon-server token';
export const SERVE_COMMAND = 'lisbon-server serve';

type Problem = Exclude<ConnectionStatus, 'ok'>;

export const BANNER_TITLE: Record<Problem, string> = {
  unconfigured: 'Lisbon is not connected to its server yet',
  unauthorized: 'The Lisbon server rejected the token',
  unreachable: 'Cannot reach the Lisbon server',
};

/** Shown on the dashboard and popup when the shared store is not usable. Renders nothing for 'ok'. */
export function ConnectionBanner({
  status,
  onOpenSettings,
  compact = false,
}: {
  status: ConnectionStatus | null;
  onOpenSettings: () => void;
  compact?: boolean;
}) {
  if (!status || status === 'ok') return null;
  const cmd = <code class="cmd">{TOKEN_COMMAND}</code>;
  return (
    <section class={`banner banner-${status}${compact ? ' compact' : ''}`} role="alert" data-status={status} aria-labelledby="banner-title">
      <h2 id="banner-title">{BANNER_TITLE[status]}</h2>
      {status === 'unconfigured' && (
        <p>Paste the server token in Settings. To print it, run {cmd} in a terminal.</p>
      )}
      {status === 'unauthorized' && (
        <p>The token saved in Settings does not match the server. Run {cmd} and paste the output in Settings.</p>
      )}
      {status === 'unreachable' && (
        <p>
          Start the server with <code class="cmd">{SERVE_COMMAND}</code> (or install it as a service), and check the URL in
          Settings. If you need the token, run {cmd}. Tracking continues; new activity is sent when the server is back.
        </p>
      )}
      <button type="button" class="link-btn" onClick={onOpenSettings}>Open settings</button>
    </section>
  );
}
