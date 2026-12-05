import { useState } from 'react';
import { api } from '../api';
import { Action, Badge, KV, Section, Show, useLoad } from '../ui';

/** Public result lookup (roll number + date of birth; no login). */
export function PublicResults() {
  const [roll, setRoll] = useState('');
  const [dob, setDob] = useState('');
  const [query, setQuery] = useState<{ roll: string; dob: string } | null>(null);
  return (
    <>
      <Section title="Look up a result">
        <form
          className="inline"
          onSubmit={(e) => {
            e.preventDefault();
            setQuery({ roll: roll.trim().toUpperCase(), dob });
          }}
        >
          <input placeholder="Roll number (R123456789)" value={roll} onChange={(e) => setRoll(e.target.value)} required pattern="[Rr][0-9]{9}" />
          <input type="date" value={dob} onChange={(e) => setDob(e.target.value)} required />
          <button type="submit">Look up</button>
        </form>
        <p className="muted">Repeated wrong attempts for a roll number are blocked for 15 minutes.</p>
      </Section>
      {query && <ResultCard key={`${query.roll}-${query.dob}`} rollNumber={query.roll} dateOfBirth={query.dob} />}
    </>
  );
}

/** The result for one candidate, with "what changed" when there are revisions. */
export function ResultCard({ rollNumber, dateOfBirth, applicantId }: { rollNumber: string; dateOfBirth: string; applicantId?: string }) {
  const result = useLoad(() => api('/results/results/lookup', { method: 'POST', body: { rollNumber, dateOfBirth }, session: null }), [rollNumber, dateOfBirth]);
  const [why, setWhy] = useState<any>(null);
  return (
    <Section title="Result">
      <Show l={result} empty={(s, e) => <p className={s === 404 ? 'muted' : 'error'}>{s === 404 ? 'No result for these details.' : e}</p>}>
        {(r) =>
          !r.published ? (
            <p className="muted">
              Results are not published yet{r.announcedAt ? `; they will be published at ${new Date(r.announcedAt).toLocaleString()}` : ''}.
            </p>
          ) : (
            <>
              <KV
                rows={[
                  ['Name', r.name],
                  ['Roll number', r.rollNumber],
                  ['Shift', r.shift],
                  ['Raw marks', r.rawMarks],
                  ['Normalised marks', r.normalisedMarks.toFixed(2)],
                  ['Wrong answers', r.wrongAnswers],
                  ['Rank', r.rank.toLocaleString('en-IN')],
                  ['Result revision', <>Revision {r.revisionNo} {r.changedInThisRevision && <Badge value="CHANGED in this revision" />}</>],
                ]}
              />
              <div className="row">
                <Action
                  label="Why did my marks change?"
                  run={async () => {
                    const changes = await api('/results/results/changes', { method: 'POST', body: { rollNumber, dateOfBirth }, session: null });
                    const marks = applicantId ? await api(`/scoring/candidates/${applicantId}/marks-changes`).catch(() => null) : null;
                    setWhy({ changes, marks });
                    return 'Loaded';
                  }}
                />
              </div>
              {why && <WhyChanged changes={why.changes} marks={why.marks} />}
            </>
          )
        }
      </Show>
    </Section>
  );
}

export function WhyChanged({ changes, marks }: { changes?: any; marks?: any }) {
  return (
    <>
      {changes && (
        <>
          <h2>Result revisions</h2>
          <table>
            <thead>
              <tr><th>Revision</th><th>Live from</th><th>Reason</th><th>Raw</th><th>Normalised</th><th>Rank</th></tr>
            </thead>
            <tbody>
              {changes.revisions.map((v: any) => (
                <tr key={v.revisionNo}>
                  <td>{v.revisionNo}</td>
                  <td>{new Date(v.liveFrom).toLocaleString()}</td>
                  <td>{v.reason}</td>
                  <td>{v.result?.rawMarks}</td>
                  <td>{v.result?.normalisedMarks?.toFixed(2)}</td>
                  <td>{v.result?.rank}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {marks && (
        <>
          <h2>Answer key changes that affected your marks</h2>
          <p className="muted">
            Key version {marks.keyVersions.old?.version ?? '—'} → {marks.keyVersions.new.version}. Raw marks {marks.raw.old ?? '—'} → {marks.raw.new}
            {marks.normalised.new && <> ; normalised {marks.normalised.old?.mark ?? '—'} → {marks.normalised.new.mark}</>}.
          </p>
          {marks.questionsChanged.length === 0 ? (
            <p className="muted">No answer key change affected your sheet.</p>
          ) : (
            <table>
              <thead>
                <tr><th>Question</th><th>Old answer</th><th>New answer</th><th>You marked</th><th>Change</th></tr>
              </thead>
              <tbody>
                {marks.questionsChanged.map((q: any) => (
                  <tr key={q.question}>
                    <td>{q.question}</td>
                    <td>{Array.isArray(q.oldAccepted) ? q.oldAccepted.join(' or ') : q.oldAccepted}</td>
                    <td>{Array.isArray(q.newAccepted) ? q.newAccepted.join(' or ') : q.newAccepted}</td>
                    <td>{q.candidateMarked}</td>
                    <td>{q.change > 0 ? `+${q.change}` : q.change}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </>
  );
}
