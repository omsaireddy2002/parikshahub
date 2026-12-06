import { useState } from 'react';
import { api, ApiError } from '../api';
import { Action, Badge, formatIST, KV, Section, Show, useLoad } from '../ui';

type Notice = { tone: 'info' | 'warn' | 'bad'; text: string };

/** DD/MM/YYYY (as Indian users write it) -> YYYY-MM-DD (what the API has always received), or null if not a real date. */
function toIsoDate(day: string, month: string, year: string): string | null {
  const d = Number(day);
  const m = Number(month);
  const y = Number(year);
  if (!Number.isInteger(d) || !Number.isInteger(m) || !/^\d{4}$/.test(year)) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

const minutes = (seconds: number) => Math.max(1, Math.ceil(seconds / 60));

/** What to tell the candidate when the lookup does not return a result. */
function noticeFor(err: unknown): Notice {
  if (err instanceof ApiError && err.status === 404) {
    return { tone: 'warn', text: "We couldn't find a result for these details. Please check your roll number and date of birth." };
  }
  if (err instanceof ApiError && err.status === 429) {
    const body = (err.body ?? {}) as { retryAfterSeconds?: number; error?: string };
    const wait = typeof body.retryAfterSeconds === 'number' ? body.retryAfterSeconds : null;
    if (String(body.error ?? '').includes('roll number')) {
      return { tone: 'bad', text: `Too many attempts for this roll number. Please try again after 15 minutes.${wait ? ` (About ${minutes(wait)} min remaining.)` : ''}` };
    }
    return { tone: 'bad', text: `Too many requests right now. Please try again${wait ? ` in about ${wait < 90 ? `${wait} seconds` : `${minutes(wait)} min`}` : ' shortly'}.` };
  }
  return { tone: 'bad', text: 'Something went wrong. Please try again in a minute.' };
}

/** Public result lookup (roll number + date of birth; no login). */
export function PublicResults() {
  const [roll, setRoll] = useState('');
  const [day, setDay] = useState('');
  const [month, setMonth] = useState('');
  const [year, setYear] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [result, setResult] = useState<{ body: any; rollNumber: string; dateOfBirth: string } | null>(null);
  const digits = (v: string, max: number) => v.replace(/\D/g, '').slice(0, max);

  const reset = () => {
    setRoll('');
    setDay('');
    setMonth('');
    setYear('');
    setNotice(null);
    setResult(null);
    window.setTimeout(() => document.getElementById('result-roll')?.focus(), 0);
  };

  if (result?.body.published) {
    return <PublicResultCard r={result.body} rollNumber={result.rollNumber} dateOfBirth={result.dateOfBirth} onAgain={reset} />;
  }

  return (
    <div className="lookup">
      <section className="card lookup-card">
        <h1>Check your result</h1>
        <p className="muted">Enter your roll number and date of birth as printed on your admit card. No login needed.</p>
        <form
          className="lookup-form"
          onSubmit={async (e) => {
            e.preventDefault();
            const rollNumber = roll.trim().toUpperCase();
            const dateOfBirth = toIsoDate(day, month, year);
            if (!/^R\d{9}$/.test(rollNumber)) return setNotice({ tone: 'warn', text: 'A roll number is R followed by 9 digits, e.g. R100000001.' });
            if (!dateOfBirth) return setNotice({ tone: 'warn', text: 'Please enter a valid date of birth (DD/MM/YYYY).' });
            setBusy(true);
            setNotice(null);
            try {
              const body = await api('/results/results/lookup', { method: 'POST', body: { rollNumber, dateOfBirth }, session: null });
              if (body.published) setResult({ body, rollNumber, dateOfBirth });
              else
                setNotice({
                  tone: 'info',
                  text: `Results are not published yet${body.announcedAt ? `; they will be published at ${new Date(body.announcedAt).toLocaleString('en-IN')}` : ''}.`,
                });
            } catch (err) {
              setNotice(noticeFor(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          <div className="field">
            <label htmlFor="result-roll">Roll number</label>
            <input
              id="result-roll"
              value={roll}
              onChange={(e) => setRoll(e.target.value.toUpperCase().replace(/\s+/g, ''))}
              placeholder="e.g. R100000001"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              maxLength={10}
              required
            />
          </div>
          <fieldset className="field dob">
            <legend>Date of birth</legend>
            <div className="dob-parts">
              <label>
                <span>Day</span>
                <input inputMode="numeric" placeholder="DD" value={day} onChange={(e) => setDay(digits(e.target.value, 2))} maxLength={2} required aria-label="Day (DD)" />
              </label>
              <label>
                <span>Month</span>
                <input inputMode="numeric" placeholder="MM" value={month} onChange={(e) => setMonth(digits(e.target.value, 2))} maxLength={2} required aria-label="Month (MM)" />
              </label>
              <label className="year">
                <span>Year</span>
                <input inputMode="numeric" placeholder="YYYY" value={year} onChange={(e) => setYear(digits(e.target.value, 4))} maxLength={4} required aria-label="Year (YYYY)" />
              </label>
            </div>
          </fieldset>
          <button type="submit" className="big" disabled={busy} aria-busy={busy}>
            {busy ? 'Checking…' : 'Check result'}
          </button>
        </form>
        <div aria-live="polite">{notice && <p className={`notice ${notice.tone}`} role={notice.tone === 'info' ? 'status' : 'alert'}>{notice.text}</p>}</div>
        <p className="small-note">For your security, after several wrong attempts this roll number is paused for 15 minutes.</p>
      </section>
    </div>
  );
}

/** A published result, from exactly the fields the lookup returned. */
function PublicResultCard({ r, rollNumber, dateOfBirth, onAgain }: { r: any; rollNumber: string; dateOfBirth: string; onAgain: () => void }) {
  const [why, setWhy] = useState<any>(null);
  return (
    <div className="lookup">
      <section className="card result-card" aria-labelledby="result-name">
        <div className="result-head">
          <div>
            <p className="muted result-label">Result</p>
            <h1 id="result-name">{r.name}</h1>
            <p className="muted">Roll number {r.rollNumber} · Shift {r.shift}</p>
          </div>
          <div className="result-badges">
            <Badge value="PUBLISHED" />
            {r.changedInThisRevision && <Badge value={`CHANGED IN REVISION ${r.revisionNo}`} />}
          </div>
        </div>
        <div className="marks">
          <div className="mark main">
            <span className="mark-label">Normalised marks</span>
            <span className="mark-value">{Number(r.normalisedMarks).toFixed(2)}</span>
          </div>
          <div className="mark">
            <span className="mark-label">Raw marks</span>
            <span className="mark-value">{r.rawMarks}</span>
          </div>
          <div className="mark">
            <span className="mark-label">Rank</span>
            <span className="mark-value">
              {Number(r.rank).toLocaleString('en-IN')}
              {r.totalCandidates ? <small> of {Number(r.totalCandidates).toLocaleString('en-IN')}</small> : null}
            </span>
          </div>
        </div>
        <KV
          rows={[
            ['Wrong answers', r.wrongAnswers],
            ['Result revision', `Revision ${r.revisionNo}`],
            ['Published', formatIST(r.liveSince)],
          ]}
        />
        {why && (
          <div className="why">
            <WhyChanged changes={why} />
          </div>
        )}
        <div className="result-actions no-print">
          <button type="button" className="big" onClick={onAgain}>
            Check another result
          </button>
          <button type="button" className="secondary big" onClick={() => window.print()}>
            Print
          </button>
          {(
            <Action
              label="Why did my marks change?"
              secondary
              run={async () => {
                setWhy(await api('/results/results/changes', { method: 'POST', body: { rollNumber, dateOfBirth }, session: null }).catch((e: unknown) => ({ unavailable: e })));
                return ''; // the explanation itself is the feedback
              }}
            />
          )}
        </div>
        <p className="small-note print-only">Printed from ParikshaHub (Saptagiri State Recruitment Board, fictional) on {new Date().toLocaleString('en-IN')}.</p>
      </section>
    </div>
  );
}

/** The result for one candidate, with "what changed" when there are revisions. */
export function ResultCard({ rollNumber, dateOfBirth, applicantId }: { rollNumber: string; dateOfBirth: string; applicantId?: string }) {
  const result = useLoad(() => api('/results/results/lookup', { method: 'POST', body: { rollNumber, dateOfBirth }, session: null }), [rollNumber, dateOfBirth]);
  const [why, setWhy] = useState<any>(null);
  return (
    <Section title="Result">
      <Show l={result} empty={(s, e) => <p className={s === 404 ? 'empty' : 'error'}>{s === 404 ? 'No result for these details.' : e}</p>}>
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
                  secondary
                  run={async () => {
                    // Each part may be missing or fail on its own; show what we have and say what we don't.
                    const changes = await api('/results/results/changes', { method: 'POST', body: { rollNumber, dateOfBirth }, session: null }).catch((e: unknown) => ({ unavailable: e }));
                    const marks = applicantId ? await api(`/scoring/candidates/${applicantId}/marks-changes`).catch((e: unknown) => ({ unavailable: e })) : null;
                    setWhy({ changes, marks });
                    return ''; // the explanation itself is the feedback
                  }}
                />
              </div>
              {why && (
                <div className="why">
                  <WhyChanged changes={why.changes} marks={why.marks} />
                </div>
              )}
            </>
          )
        }
      </Show>
    </Section>
  );
}

/** A friendly sentence for a part of "why did my marks change" that could not be loaded. */
function unavailableText(what: 'revisions' | 'marks', err: unknown): string {
  const status = err instanceof ApiError ? err.status : null;
  if (status === 404) {
    return what === 'marks'
      ? "Your marks haven't been published yet. This page will explain any change after results are announced."
      : 'No result revisions to show yet. This page will explain any change after results are announced.';
  }
  if (status === 403 || status === 401) return 'You are not allowed to see this. Please sign in again with your own account.';
  return 'This part could not be loaded right now. Please try again in a minute.';
}

const fmtMarks = (n: unknown) => (typeof n === 'number' ? (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0$/, '')) : '—');
const fmtNorm = (n: unknown) => (typeof n === 'number' ? n.toFixed(2) : '—');

/** One sentence for the change from revision `prev` to revision `cur`, from published data only. */
function describeChange(prev: any, cur: any, keyVersionNo: Map<string, number>): string {
  const when = formatIST(cur.liveFrom);
  const reason = cur.reason ? `${String(cur.reason).replace(/\.$/, '')}.` : '';
  if (!cur.result) return `Revision ${cur.revisionNo} (published ${when}): ${reason} Your result is not part of this revision.`;
  if (!prev?.result) return `Revision ${cur.revisionNo} (published ${when}): ${reason} Raw marks ${fmtMarks(cur.result.rawMarks)}, normalised ${fmtNorm(cur.result.normalisedMarks)}, rank ${cur.result.rank}.`;
  const a = prev.result;
  const b = cur.result;
  const same = a.rawMarks === b.rawMarks && a.normalisedMarks === b.normalisedMarks && a.rank === b.rank;
  let key = '';
  if (prev.keyVersionId && cur.keyVersionId) {
    if (prev.keyVersionId === cur.keyVersionId) key = ' Answer key for your shift: unchanged.';
    else {
      const from = keyVersionNo.get(prev.keyVersionId);
      const to = keyVersionNo.get(cur.keyVersionId);
      key = from && to ? ` Answer key for your shift: version ${from} → ${to}.` : ' Answer key for your shift: revised.';
    }
  }
  const marks = same
    ? 'Your marks and rank did not change.'
    : `Raw marks ${fmtMarks(a.rawMarks)} → ${fmtMarks(b.rawMarks)}, normalised ${fmtNorm(a.normalisedMarks)} → ${fmtNorm(b.normalisedMarks)}, rank ${a.rank} → ${b.rank}.`;
  return `Revision ${cur.revisionNo} (published ${when}): ${reason} ${marks}${key}`;
}

/**
 * "Why did my marks change", explained from the PUBLISHED revisions (results service):
 *  - one revision: "Your marks haven't changed since they were first published on <date>.";
 *  - later revisions: for each, what changed (old vs new marks and rank), the reason, and whether
 *    the answer key for the candidate's shift changed.
 * Question-by-question detail comes from scoring, and is shown only when scoring's comparison is
 * for exactly the answer key versions the published revisions used (scoring's data can be newer
 * or different from what was published). Every part may be missing or have failed; nothing here
 * may throw on missing data. Without revisions (helpdesk view) the scoring detail is shown alone.
 */
export function WhyChanged({ changes, marks }: { changes?: any; marks?: any }) {
  const revisions: any[] = Array.isArray(changes?.revisions) ? changes.revisions : [];
  const keyNew = marks?.keyVersions?.new;
  const keyOld = marks?.keyVersions?.old;
  const questions: any[] = Array.isArray(marks?.questionsChanged) ? marks.questionsChanged : [];
  const keyVersionNo = new Map<string, number>();
  if (keyOld?.keyVersionId && typeof keyOld.version === 'number') keyVersionNo.set(keyOld.keyVersionId, keyOld.version);
  if (keyNew?.keyVersionId && typeof keyNew.version === 'number') keyVersionNo.set(keyNew.keyVersionId, keyNew.version);
  const latest = revisions[revisions.length - 1];
  const previous = revisions[revisions.length - 2];
  // Scoring's detail explains the published change only if it compares the same two key versions.
  const detailMatches =
    !!keyNew && !!latest && !!previous && latest.keyVersionId === keyNew.keyVersionId && previous.keyVersionId === (keyOld?.keyVersionId ?? null) && previous.keyVersionId !== latest.keyVersionId;
  const showDetail = !changes ? !!keyNew : detailMatches;

  return (
    <>
      {changes?.unavailable ? (
        <p className="empty">{unavailableText('revisions', changes.unavailable)}</p>
      ) : changes && revisions.length === 0 ? (
        <p className="empty">No result revisions to show yet. This page will explain any change after results are announced.</p>
      ) : changes && revisions.length === 1 ? (
        <p className="why-sentence">Your marks haven&apos;t changed since they were first published on {formatIST(revisions[0].liveFrom)}.</p>
      ) : changes && (
        <>
          <h2>What changed</h2>
          <ul className="why-list">
            {revisions.slice(1).map((cur, i) => (
              <li key={cur.revisionNo}>{describeChange(revisions[i], cur, keyVersionNo)}</li>
            ))}
          </ul>
          <table>
            <thead>
              <tr><th>Revision</th><th>Published</th><th>Reason</th><th>Raw</th><th>Normalised</th><th>Rank</th></tr>
            </thead>
            <tbody>
              {revisions.map((v: any) => (
                <tr key={v.revisionNo}>
                  <td>{v.revisionNo}</td>
                  <td>{formatIST(v.liveFrom)}</td>
                  <td>{v.reason}</td>
                  <td>{fmtMarks(v.result?.rawMarks)}</td>
                  <td>{fmtNorm(v.result?.normalisedMarks)}</td>
                  <td>{v.result?.rank ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {!changes && marks?.unavailable ? (
        <p className="empty">{unavailableText('marks', marks.unavailable)}</p>
      ) : !changes && marks && !keyNew ? (
        // e.g. { scores: [], message: 'not scored yet' }: the sheet exists but has no marks yet.
        <p className="empty">This candidate&apos;s sheet has not been scored yet, so there is no answer key change to explain.</p>
      ) : changes && revisions.length > 1 && marks && !showDetail ? (
        <p className="muted">A question-by-question breakdown is not available for this published result.</p>
      ) : showDetail && (
        <>
          <h2>Answer key changes that affected these marks</h2>
          <p className="muted">
            Key version {keyOld?.version ?? '—'} → {keyNew.version ?? '—'}. Raw marks {fmtMarks(marks.raw?.old)} → {fmtMarks(marks.raw?.new)}
            {marks.normalised?.new && <>; normalised {fmtNorm(marks.normalised?.old?.mark)} → {fmtNorm(marks.normalised.new.mark)}</>}.
          </p>
          {questions.length === 0 ? (
            <p className="empty">No answer key change affected this sheet.</p>
          ) : (
            <table>
              <thead>
                <tr><th>Question</th><th>Old answer</th><th>New answer</th><th>Marked</th><th>Change</th></tr>
              </thead>
              <tbody>
                {questions.map((q: any) => (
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
