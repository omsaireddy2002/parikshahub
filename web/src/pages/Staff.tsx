import { useState } from 'react';
import { api, rupees } from '../api';
import { Action, Badge, KV, Section, Show, useLoad } from '../ui';
import { WhyChanged } from './Results';
import { InvariantList } from './Health';

/** Subject expert: answer key versions, publish a revision, re-scoring processes. */
export function SubjectExpert() {
  const [shift, setShift] = useState(1);
  const keys = useLoad(() => api(`/scoring/keys/${shift}`), [shift]);
  const processes = useLoad(() => api('/scoring/processes'), [], 3000);
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('DROP');
  const [status, setStatus] = useState<'PROVISIONAL' | 'FINAL'>('PROVISIONAL');
  const [reason, setReason] = useState('');
  const [edits, setEdits] = useState<Record<number, string>>({});

  return (
    <>
      <Section
        title="Answer keys"
        actions={
          <select value={shift} onChange={(e) => (setShift(Number(e.target.value)), setEdits({}))}>
            {[1, 2, 3].map((s) => <option key={s} value={s}>Shift {s}</option>)}
          </select>
        }
      >
        <Show l={keys}>
          {(ks: any[]) => {
            if (ks.length === 0) return <p className="empty">No key published for shift {shift} yet.</p>;
            const latest = ks[ks.length - 1];
            return (
              <>
                <table>
                  <thead><tr><th>Version</th><th>Status</th><th>Published</th><th>Reason</th><th>Dropped questions</th></tr></thead>
                  <tbody>
                    {ks.map((k) => (
                      <tr key={k.keyVersionId}>
                        <td>{k.version}</td>
                        <td><Badge value={k.status} /></td>
                        <td>{new Date(k.publishedAt).toLocaleString()}</td>
                        <td>{k.reason}</td>
                        <td>{k.answers.filter((a: any) => a.dropped).map((a: any) => a.q).join(', ') || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <h2 style={{ marginTop: 12 }}>Publish a revised key (based on version {latest.version})</h2>
                <div className="row">
                  Question <input type="number" min={1} max={150} value={question} onChange={(e) => setQuestion(e.target.value)} style={{ width: 80 }} />
                  becomes
                  <select value={answer} onChange={(e) => setAnswer(e.target.value)}>
                    {['DROP', 'A', 'B', 'C', 'D', 'A,B', 'A,C', 'A,D', 'B,C', 'B,D', 'C,D'].map((o) => <option key={o}>{o}</option>)}
                  </select>
                  <button className="secondary" disabled={!question} onClick={() => setEdits({ ...edits, [Number(question)]: answer })}>Add change</button>
                </div>
                <p className="muted">Changes: {Object.entries(edits).map(([q, a]) => `Q${q} → ${a}`).join('; ') || 'none'}</p>
                <div className="row">
                  <select value={status} onChange={(e) => setStatus(e.target.value as 'PROVISIONAL' | 'FINAL')}>
                    <option>PROVISIONAL</option>
                    <option>FINAL</option>
                  </select>
                  <input placeholder="Reason (e.g. objections upheld)" value={reason} onChange={(e) => setReason(e.target.value)} size={36} />
                  <Action
                    label={`Publish version ${latest.version + 1}`}
                    disabled={!reason.trim()}
                    confirm={status === 'FINAL' ? 'A FINAL key cannot be revised again. Publish?' : undefined}
                    run={async () => {
                      const answers = latest.answers.map((a: any) => {
                        const e = edits[a.q];
                        if (!e) return a;
                        return e === 'DROP' ? { q: a.q, dropped: true } : { q: a.q, accepted: e.split(',') };
                      });
                      const r = await api('/scoring/keys', { method: 'POST', body: { shift, status, reason, answers } });
                      setEdits({});
                      keys.reload();
                      processes.reload();
                      return `Version ${r.version} published; re-scoring started`;
                    }}
                  />
                </div>
              </>
            );
          }}
        </Show>
      </Section>

      <Section title="Re-scoring processes">
        <Show l={processes}>
          {(ps: any[]) => (
            <table>
              <thead><tr><th>Shift</th><th>Status</th><th>Started</th><th>Sheets at start</th><th>Failure</th></tr></thead>
              <tbody>
                {ps.map((p) => (
                  <tr key={p.id}>
                    <td>{p.shift}</td>
                    <td><Badge value={p.status} /></td>
                    <td>{new Date(p.startedAt).toLocaleString()}</td>
                    <td>{p.expectedAtStart}</td>
                    <td className="error">{p.failedStep ? `${p.failedStep}: ${p.failureReason}` : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Show>
      </Section>
    </>
  );
}

/** Finance: fees, refunds and the invariant 1 check. */
export function Finance() {
  const overview = useLoad(() => api('/payments/finance/overview'), [], 5000);
  const inv = useLoad(() => api('/payments/invariants'), [], 10000);
  return (
    <>
      <Section title="Invariant 1: nobody charged twice, refunds exactly once">
        <Show l={inv}>{(r) => <InvariantList checks={r.checks} />}</Show>
      </Section>
      <Show l={overview}>
        {(o) => (
          <>
            <Section title="Fees">
              <KV rows={Object.entries(o.feesByStatus).map(([k, v]) => [k, String(v)] as [string, string])} />
              <table style={{ marginTop: 8 }}>
                <thead><tr><th>Applicant</th><th>Status</th><th>Amount</th><th>Settled</th><th>Gateway orders</th></tr></thead>
                <tbody>
                  {o.recentFees.map((f: any) => (
                    <tr key={f.applicantId}>
                      <td><code>{f.applicantId.slice(0, 8)}</code></td>
                      <td><Badge value={f.status} /></td>
                      <td>{rupees(f.amountPaise)}</td>
                      <td>{f.settledAt ? new Date(f.settledAt).toLocaleString() : '—'}</td>
                      <td>{f.orders.map((x: any) => x.status).join(', ') || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Section>
            <Section title="Refunds">
              {o.refunds.length === 0 ? (
                <p className="empty">No refunds.</p>
              ) : (
                <table>
                  <thead><tr><th>Gateway transaction</th><th>Amount</th><th>Status</th><th>Reason</th><th>Attempts</th></tr></thead>
                  <tbody>
                    {o.refunds.map((r: any) => (
                      <tr key={r.gatewayTxnId}>
                        <td><code>{r.gatewayTxnId}</code></td>
                        <td>{rupees(r.amountPaise)}</td>
                        <td><Badge value={r.status} /></td>
                        <td>{r.reason}</td>
                        <td>{r.attempts}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Section>
          </>
        )}
      </Show>
    </>
  );
}

/** Scanning operator: alerts (e.g. corrupt sheets), batches per hub, missing sheets, review queue (read-only). */
export function Scanning() {
  const alerts = useLoad(() => api('/notifications/alerts'), [], 5000);
  const batches = useLoad(() => api('/scoring/scan/batches'), [], 5000);
  const review = useLoad(() => api('/scoring/review/sheets'), [], 10000);
  const [open, setOpen] = useState<{ hubId: string; batchId: string } | null>(null);
  const detail = useLoad(() => (open ? api(`/scoring/scan/batches/${open.hubId}/${open.batchId}`) : Promise.resolve(null)), [open?.hubId, open?.batchId]);
  return (
    <>
      <Section title="Alerts (need action)">
        <Show l={alerts}>
          {(as: any[]) =>
            as.length === 0 ? (
              <p className="empty">No alerts.</p>
            ) : (
              <table>
                <thead><tr><th>Raised</th><th>Type</th><th>Message</th><th>Trace ID</th></tr></thead>
                <tbody>
                  {as.map((a) => (
                    <tr key={a.id}>
                      <td>{new Date(a.raisedAt).toLocaleString()}</td>
                      <td><Badge value={a.alertType} /></td>
                      <td>{a.message}</td>
                      <td><code>{a.traceId ?? ''}</code></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )
          }
        </Show>
      </Section>
      <Section title="Upload batches">
        <Show l={batches}>
          {(bs: any[]) =>
            bs.length === 0 ? (
              <p className="empty">No batches yet.</p>
            ) : (
              <table>
                <thead><tr><th>Hub</th><th>Batch</th><th>Sheets</th><th>Received</th><th>Missing</th><th>Created</th><th /></tr></thead>
                <tbody>
                  {bs.map((b) => (
                    <tr key={`${b.hubId}/${b.batchId}`}>
                      <td>{b.hubId}</td>
                      <td>{b.batchId}</td>
                      <td>{b.sheets}</td>
                      <td>{b.received}</td>
                      <td>{b.missing > 0 ? <Badge value={`${b.missing} missing`} /> : <Badge value="complete" />}</td>
                      <td>{new Date(b.createdAt).toLocaleString()}</td>
                      <td><button className="secondary" onClick={() => setOpen({ hubId: b.hubId, batchId: b.batchId })}>Details</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )
          }
        </Show>
        {open && (
          <Show l={detail}>
            {(d) =>
              d && (
                <>
                  <h2 style={{ marginTop: 12 }}>{d.hubId} / {d.batchId}</h2>
                  <p>Missing ({d.missing.length}): {d.missing.slice(0, 50).join(', ') || 'none'}{d.missing.length > 50 ? ' …' : ''}</p>
                  <p>Conflicts ({d.conflicts.length}): {d.conflicts.join(', ') || 'none'}</p>
                </>
              )
            }
          </Show>
        )}
      </Section>
      <Section title="Review queue (sheets that need a person)">
        <Show l={review}>
          {(r) => (
            <>
              <table>
                <thead><tr><th>Sheet</th><th>Status</th><th>Reason</th><th>Hub / batch</th></tr></thead>
                <tbody>
                  {r.sheets.map((s: any) => (
                    <tr key={s.sheetId}>
                      <td><code>{s.sheetId}</code></td>
                      <td><Badge value={s.status} /></td>
                      <td>{s.reviewReason}</td>
                      <td>{s.firstHubId} / {s.firstBatchId}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {r.sheets.length === 0 && <p className="empty">Nothing waiting.</p>}
              <p className="muted">Barcode conflicts flagged: {r.conflicts.length}</p>
            </>
          )}
        </Show>
      </Section>
    </>
  );
}

/** Helpdesk: find a candidate; where is the admit card; why did marks change. No photo, no answer sheet. */
export function Helpdesk() {
  const [roll, setRoll] = useState('');
  const [query, setQuery] = useState('');
  const app = useLoad(() => (query ? api(`/allocation/applications?rollNumber=${encodeURIComponent(query)}`) : Promise.resolve(null)), [query]);
  return (
    <>
      <Section title="Find a candidate">
        <form className="inline" onSubmit={(e) => (e.preventDefault(), setQuery(roll.trim().toUpperCase()))}>
          <input placeholder="Roll number" value={roll} onChange={(e) => setRoll(e.target.value)} required />
          <button type="submit">Search</button>
        </form>
      </Section>
      {query && (
        <Show l={app} empty={(s, e) => <Section title="Candidate"><p className={s === 404 ? 'empty' : 'error'}>{s === 404 ? 'No candidate with that roll number.' : e}</p></Section>}>
          {(a) => a && <HelpdeskCandidate a={a} />}
        </Show>
      )}
    </>
  );
}

function HelpdeskCandidate({ a }: { a: any }) {
  const fee = useLoad(() => api(`/payments/fees/${a.id}`), [a.id]);
  const card = useLoad(() => api(`/allocation/applications/${a.id}/admit-card`), [a.id]);
  const marks = useLoad(() => api(`/scoring/candidates/${a.id}/marks-changes`), [a.id]);
  return (
    <>
      <Section title={`${a.name} (${a.rollNumber})`}>
        <KV rows={[['Application', <Badge value={a.status} />], ['Fee waiver', a.feeWaiver ? 'yes' : 'no'], ['Date of birth', a.dateOfBirth]]} />
      </Section>
      <Section title="Fee">
        <Show l={fee} empty={(s, e) => <p className={s === 404 ? 'empty' : 'error'}>{s === 404 ? 'No fee record yet.' : e}</p>}>
          {(f) => <KV rows={[['Status', <Badge value={f.status} />], ['Orders', f.orders.map((o: any) => o.status).join(', ') || '—'], ['Refunds', f.refunds.length]]} />}
        </Show>
      </Section>
      <Section title="Where is the admit card?">
        <Show l={card} empty={(s, e) => <p className={s === 404 ? 'empty' : 'error'}>{s === 404 ? 'No admit card issued yet (no seat allocated).' : e}</p>}>
          {(c) => (
            <p>
              <Badge value={c.status} /> version {c.version}
              {c.status === 'PENDING' && c.cardsAhead !== null && <> — about {c.cardsAhead} cards ahead{c.etaSeconds !== null ? `, ~${Math.max(1, Math.round(c.etaSeconds / 60))} min` : ''}</>}
              {c.status === 'GENERATED' && <> — ready; the candidate downloads it from their own login</>}
              {c.reason && <> — {c.reason}</>}
            </p>
          )}
        </Show>
      </Section>
      <Section title="Why did the marks change?">
        <Show l={marks} empty={(s, e) => <p className={s === 404 ? 'empty' : 'error'}>{s === 404 ? 'No scored sheet for this candidate.' : e}</p>}>{(m) => <WhyChanged marks={m} />}</Show>
      </Section>
    </>
  );
}

/** Department: what has been published (selection lists per post come with Scenario 14). */
export function Department() {
  const pub = useLoad(() => api('/results/publications/current'), [], 10000);
  return (
    <Section title="Published results">
      <Show l={pub} empty={(s, e) => <p className={s === 404 ? 'empty' : 'error'}>{s === 404 ? 'Nothing published yet.' : e}</p>}>
        {(p) => (
          <table>
            <thead><tr><th>Revision</th><th>Status</th><th>Live from</th><th>Reason</th><th>Candidates</th></tr></thead>
            <tbody>
              {p.revisions.map((r: any) => (
                <tr key={r.id}><td>{r.revisionNo}</td><td><Badge value={r.status} /></td><td>{new Date(r.liveFrom).toLocaleString()}</td><td>{r.reason}</td><td>{r.rowCount}</td></tr>
              ))}
            </tbody>
          </table>
        )}
      </Show>
      <p className="muted">Signed notifications of selections for your posts are not built yet.</p>
    </Section>
  );
}
