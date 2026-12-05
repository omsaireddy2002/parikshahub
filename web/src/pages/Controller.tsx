import { useState } from 'react';
import { api } from '../api';
import { Action, Badge, KV, Section, Show, useLoad } from '../ui';

/** Exam controller: allocation, admit card progress, result publication, and the demo clock. */
export function Controller() {
  const runs = useLoad(() => api('/allocation/allocation/runs'), [], 5000);
  const progress = useLoad(() => api('/allocation/admit-cards/progress'), [], 3000);
  return (
    <>
      <Section title="Seat allocation" actions={<Action label="Start allocation run" run={async () => (runs.reload(), `Run ${(await api('/allocation/allocation/runs', { method: 'POST' })).runId} queued`)} />}>
        <Show l={runs}>
          {(rs: any[]) =>
            rs.length === 0 ? (
              <p className="empty">No runs yet.</p>
            ) : (
              <table>
                <thead>
                  <tr><th>Requested</th><th>Status</th><th>Active</th><th>Allocated</th><th>Outside preference</th><th>Accessibility</th><th>Result hash</th></tr>
                </thead>
                <tbody>
                  {rs.map((r) => (
                    <tr key={r.runId}>
                      <td>{new Date(r.requestedAt).toLocaleString()}</td>
                      <td><Badge value={r.status} /></td>
                      <td>{r.active ? 'yes' : ''}</td>
                      <td>{r.allocatedCount ?? '—'} / {r.eligibleCount ?? '—'}</td>
                      <td>{r.outsidePreferenceCount ?? '—'}</td>
                      <td>{r.accessibilityCount ?? '—'}</td>
                      <td><code>{r.resultHash?.slice(0, 12) ?? '—'}</code></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )
          }
        </Show>
      </Section>

      <Section title="Admit card generation">
        <Show l={progress} empty={(s, e) => <p className={s === 404 ? 'empty' : 'error'}>{s === 404 ? 'No admit card batch yet (cards are created when an allocation run becomes active).' : e}</p>}>
          {(p) => (
            <KV
              rows={[
                ['Generated', `${p.generated.toLocaleString('en-IN')} / ${p.total.toLocaleString('en-IN')}`],
                ['Pending', p.pending.toLocaleString('en-IN')],
                ['Failed (retrying)', p.failed],
                ['Superseded / withdrawn', p.ended],
                ['Rate', p.ratePerSecond ? `${p.ratePerSecond} cards/s` : '—'],
                ['ETA', p.etaSeconds !== null ? `${Math.round(p.etaSeconds / 60)} min` : '—'],
              ]}
            />
          )}
        </Show>
      </Section>

      <Publication />
      <DemoClock />
    </>
  );
}

function Publication() {
  const pub = useLoad(() => api('/results/publications/current'), [], 5000);
  const norm = useLoad(() => api('/scoring/normalisation/latest'), []);
  const [announcedAt, setAnnouncedAt] = useState('');
  const [reason, setReason] = useState('');
  return (
    <Section title="Result publication">
      <Show l={norm} empty={(s, e) => <p className={s === 404 ? 'empty' : 'error'}>{s === 404 ? 'No normalisation version yet (publish FINAL keys first).' : e}</p>}>
        {(n) => <p className="muted">Latest normalisation: version {n.version} ({n.overallN} candidates, {n.reviewPending} in review), id <code>{n.id}</code></p>}
      </Show>
      <Show l={pub} empty={(s, e) => (s === 404 ? <ScheduleForm normId={norm.data?.id} value={announcedAt} onChange={setAnnouncedAt} onDone={pub.reload} /> : <p className="error">{e}</p>)}>
        {(p) => (
          <>
            <p>Announced for <strong>{new Date(p.announcedAt).toLocaleString()}</strong></p>
            <table>
              <thead>
                <tr><th>Revision</th><th>Status</th><th>Live from</th><th>Reason</th><th>Rows</th><th>Error</th></tr>
              </thead>
              <tbody>
                {p.revisions.map((r: any) => (
                  <tr key={r.id}>
                    <td>{r.revisionNo}</td>
                    <td><Badge value={r.status} /></td>
                    <td>{new Date(r.liveFrom).toLocaleString()}</td>
                    <td>{r.reason}</td>
                    <td>{r.rowCount ?? '—'}</td>
                    <td className="error">{r.error ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="row">
              <input placeholder="Reason for a correction" value={reason} onChange={(e) => setReason(e.target.value)} size={40} />
              <Action
                label="Publish a correction (new revision) from the latest normalisation"
                disabled={!norm.data || reason.trim().length < 5}
                run={async () => {
                  const r = await api('/results/publications/current/revisions', { method: 'POST', body: { normalisationVersionId: norm.data.id, reason } });
                  pub.reload();
                  return `Revision ${r.revisionNo} is being built`;
                }}
              />
            </div>
          </>
        )}
      </Show>
    </Section>
  );
}

function ScheduleForm({ normId, value, onChange, onDone }: { normId?: string; value: string; onChange: (v: string) => void; onDone: () => void }) {
  return (
    <div className="row">
      <label>
        Announced minute{' '}
        <input type="datetime-local" value={value} onChange={(e) => onChange(e.target.value)} />
      </label>
      <Action
        label="Schedule publication"
        disabled={!normId || !value}
        run={async () => {
          const at = new Date(value);
          at.setSeconds(0, 0);
          const r = await api('/results/publications', { method: 'POST', body: { normalisationVersionId: normId, announcedAt: at.toISOString() } });
          onDone();
          return `Scheduled revision ${r.revisionNo} for ${new Date(r.liveFrom).toLocaleString()}`;
        }}
      />
      <span className="muted">Refused unless every key is FINAL and no sheet is in review.</span>
    </div>
  );
}

function DemoClock() {
  const clock = useLoad(() => api('/payments/admin/clock'), [], 2000);
  const [to, setTo] = useState('');
  return (
    <section className="card demo">
      <h2>Controllable clock</h2>
      <p className="muted">Moves time for every service at once, to demonstrate the publication minute without waiting. Not available in production.</p>
      <Show l={clock}>{(c) => <p>System time: <strong>{new Date(c.now).toLocaleString()}</strong> (offset {Math.round(c.offsetMs / 1000)} s)</p>}</Show>
      <div className="row">
        <input type="datetime-local" step="1" value={to} onChange={(e) => setTo(e.target.value)} />
        <Action label="Set time" disabled={!to} run={async () => (await api('/payments/admin/clock', { method: 'POST', body: { now: new Date(to).toISOString() } }), clock.reload(), 'Clock moved')} />
        <Action label="Back to real time" run={async () => (await api('/payments/admin/clock', { method: 'DELETE' }), clock.reload(), 'Real time')} />
      </div>
    </section>
  );
}
