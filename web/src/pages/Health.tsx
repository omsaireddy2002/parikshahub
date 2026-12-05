import { api } from '../api';
import { Badge, Section, Show, useLoad } from '../ui';

/** System health: each service's health and its invariant checks (CONTROLLER). */
const SERVICES = ['identity', 'allocation', 'payments', 'scoring', 'results'] as const;
const WITH_INVARIANTS = ['payments', 'allocation', 'scoring', 'results'] as const;

export function Health() {
  return (
    <>
      <Section title="Service health">
        <table>
          <thead><tr><th>Service</th><th>Status</th><th>Database</th><th>Redis</th></tr></thead>
          <tbody>{SERVICES.map((s) => <HealthRow key={s} service={s} />)}</tbody>
        </table>
      </Section>
      {WITH_INVARIANTS.map((s) => <InvariantsCard key={s} service={s} />)}
    </>
  );
}

function HealthRow({ service }: { service: string }) {
  const h = useLoad(() => api(`/${service}/health`, { session: null }), [], 5000);
  return (
    <tr>
      <td>{service}</td>
      <td>{h.loading && !h.data ? '…' : h.data ? <Badge value={h.data.status} /> : <Badge value="down" />}</td>
      <td>{h.data?.db ?? (h.error ? 'unreachable' : '…')}</td>
      <td>{h.data?.redis ?? ''}</td>
    </tr>
  );
}

function InvariantsCard({ service }: { service: string }) {
  const inv = useLoad(() => api(`/${service}/invariants`), [], 15000);
  return (
    <Section title={`Invariants: ${service}`} actions={inv.data && <Badge value={inv.data.passed ? 'PASS' : 'FAIL'} />}>
      <Show l={inv}>{(r) => <InvariantList checks={r.checks} />}</Show>
    </Section>
  );
}

export function InvariantList({ checks }: { checks: { name: string; passed: boolean; violations: unknown[] }[] }) {
  return (
    <table>
      <tbody>
        {checks.map((c) => (
          <tr key={c.name}>
            <td style={{ width: 70 }}>{c.name.startsWith('info') ? <span className="muted">info</span> : <Badge value={c.passed ? 'PASS' : 'FAIL'} />}</td>
            <td>
              {c.name}
              {!c.passed && c.violations.length > 0 && <pre className="json">{JSON.stringify(c.violations.slice(0, 3), null, 2)}</pre>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
