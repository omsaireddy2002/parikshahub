import { api, rupees, type Session } from '../api';
import { Action, Badge, KV, Section, Show, useLoad } from '../ui';
import { ResultCard } from './Results';

/** A candidate's own records: application, fee, admit card, result. */
export function Candidate({ session }: { session: Session }) {
  const id = session.user.applicantId!;
  const app = useLoad(() => api(`/allocation/applications/${id}`), [id]);
  const fee = useLoad(() => api(`/payments/fees/${id}`), [id], 5000);
  const seat = useLoad(() => api(`/allocation/applications/${id}/allocation`), [id]);
  const card = useLoad(() => api(`/allocation/applications/${id}/admit-card`), [id], 5000);

  return (
    <>
      <Section title="My application">
        <Show l={app}>
          {(a) => (
            <KV
              rows={[
                ['Name', a.name],
                ['Roll number', a.rollNumber],
                ['Date of birth', a.dateOfBirth],
                ['District preferences', a.districtPrefs.join(', ')],
                ['Accessibility', [a.accessibility.groundFloor && 'ground floor', a.accessibility.scribe && 'scribe'].filter(Boolean).join(', ') || 'none'],
                ['Applied at', new Date(a.appliedAt).toLocaleString()],
                ['Status', <Badge value={a.status} />],
              ]}
            />
          )}
        </Show>
      </Section>

      <Section title="Exam fee">
        <Show l={fee} empty={(s, e) => <p className={s === 404 ? 'empty' : 'error'}>{s === 404 ? 'Your fee record is being created; refresh in a moment.' : `Error: ${e}`}</p>}>
          {(f) => (
            <>
              <KV rows={[['Amount', rupees(f.amountPaise)], ['Status', <Badge value={f.status} />], ['Paid at', f.settledAt ? new Date(f.settledAt).toLocaleString() : null]]} />
              {(f.status === 'PENDING' || f.status === 'FAILED') && <PayFlow applicantId={id} onDone={fee.reload} />}
              {f.refunds.length > 0 && <p className="muted">Refunds: {f.refunds.map((r: any) => `${rupees(r.amountPaise)} ${r.status}`).join(', ')}</p>}
            </>
          )}
        </Show>
      </Section>

      <Section title="Seat and admit card">
        <Show l={seat} empty={(s, e) => <p className={s === 404 ? 'empty' : 'error'}>{s === 404 ? 'No seat yet: seats are allocated after fees close.' : `Error: ${e}`}</p>}>
          {(s) => (
            <KV
              rows={[
                ['Centre', `${s.centreName} (${s.centreId})`],
                ['District', s.districtCode],
                ['Shift', s.shift],
                ['Seat', s.seatNumber],
                ['Preference', s.outsidePreference ? 'outside your preferences' : `preference ${s.preferenceRank}`],
              ]}
            />
          )}
        </Show>
        <h2 style={{ marginTop: 12 }}>Admit card</h2>
        <Show l={card} empty={(s, e) => <p className={s === 404 ? 'empty' : 'error'}>{s === 404 ? 'No admit card yet – it will appear after seat allocation.' : `Error: ${e}`}</p>}>
          {(c) =>
            c.status === 'GENERATED' ? (
              <p>
                <Badge value="GENERATED" /> Version {c.version}.{' '}
                <a href={c.downloadUrl} target="_blank" rel="noreferrer">
                  Download admit card (PDF)
                </a>{' '}
                <span className="muted">(link valid for {Math.round(c.downloadUrlExpiresInSeconds / 60)} minutes)</span>
              </p>
            ) : c.status === 'PENDING' ? (
              <p>
                <Badge value="PENDING" /> Being generated{c.priority === 'URGENT' ? ' (priority)' : ''}.{' '}
                {c.cardsAhead !== null && <>About {c.cardsAhead.toLocaleString('en-IN')} cards ahead of yours</>}
                {c.etaSeconds !== null && <>, ready in about {Math.max(1, Math.round(c.etaSeconds / 60))} min</>}.
              </p>
            ) : (
              <p>
                <Badge value={c.status} /> {c.reason}
              </p>
            )
          }
        </Show>
      </Section>

      <Show l={app}>{(a) => <ResultCard rollNumber={a.rollNumber} dateOfBirth={a.dateOfBirth} applicantId={id} />}</Show>
    </>
  );
}

/** Pay: create (or resume) the gateway order, then "pay" on the simulator's page. */
function PayFlow({ applicantId, onDone }: { applicantId: string; onDone: () => void }) {
  return (
    <div className="row">
      <Action
        label="Pay ₹500"
        run={async () => {
          const r = await api(`/payments/fees/${applicantId}/pay`, { method: 'POST' });
          if (r.status !== 'AWAITING_PAYMENT') {
            onDone();
            return `Fee is ${r.status}`;
          }
          // In real life the browser goes to the gateway's page; here the simulator's capture stands in for it.
          if (!window.confirm(`Gateway order ${r.gatewayOrderId} created. Pay ₹500 on the (simulated) gateway now?`)) return 'Payment not completed';
          await api(`/gateway/orders/${r.gatewayOrderId}/capture`, { method: 'POST' });
          setTimeout(onDone, 1500);
          return 'Paid on the gateway; confirming…';
        }}
      />
      <span className="muted">Goes through the payment gateway simulator.</span>
    </div>
  );
}
