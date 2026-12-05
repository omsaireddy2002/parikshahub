import type { Db } from './db';
import { keyEntries } from './keys';
import { isDropped, questionQuarters, quartersToMarks, type KeyEntry } from './rules';

/**
 * "Why did my marks change?" (Candidate helpdesk, Scenario 10).
 *
 * Compares the candidate's two most recent scores (key versions) and their two
 * most recent normalised marks, and lists every question whose key changed:
 * the old accepted answers, the new accepted answers (or DROPPED), what the
 * candidate marked, and the mark change. Everything is recomputed from the
 * stored keys and responses, so the explanation always matches the marks.
 */
export async function marksChanges(db: Db, applicantId: string) {
  const sheet = await db.sheet.findFirst({ where: { applicantId, status: 'SCORABLE' } });
  if (!sheet || !sheet.responses) return null;
  const scores = await db.$queryRaw<{ key_version_id: string; version: number; status: string; quarters: number; scored_at: Date }[]>`
    SELECT x.key_version_id::text, k.version, k.status::text, x.quarters, x.scored_at
      FROM scores x JOIN answer_key_versions k ON k.id = x.key_version_id
     WHERE x.sheet_id = ${sheet.sheetId}
     ORDER BY k.version DESC LIMIT 2`;
  if (scores.length === 0) return { applicantId, sheetId: sheet.sheetId, shift: sheet.shift, scores: [], message: 'not scored yet' };

  const [latest, previous] = scores;
  const norms = await db.$queryRaw<{ normalisation_version_id: string; version: number; normalised_hundredths: number; raw_quarters: number }[]>`
    SELECT m.normalisation_version_id::text, v.version, m.normalised_hundredths, m.raw_quarters
      FROM normalised_marks m JOIN normalisation_versions v ON v.id = m.normalisation_version_id
     WHERE m.applicant_id = ${applicantId}::uuid
     ORDER BY v.version DESC LIMIT 2`;
  const [normNew, normOld] = norms;

  const questions: unknown[] = [];
  if (previous) {
    const [oldKey, newKey] = await Promise.all(
      [previous.key_version_id, latest.key_version_id].map((id) => db.answerKeyVersion.findUniqueOrThrow({ where: { id } }).then(keyEntries)),
    );
    const describe = (e: KeyEntry) => (isDropped(e) ? 'DROPPED' : e.accepted);
    for (let i = 0; i < oldKey.length; i++) {
      const before = describe(oldKey[i]);
      const after = describe(newKey[i]);
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      const marked = sheet.responses[i];
      const oldQ = questionQuarters(oldKey[i], marked);
      const newQ = questionQuarters(newKey[i], marked);
      questions.push({
        question: i + 1,
        oldAccepted: before,
        newAccepted: after,
        candidateMarked: marked === '-' ? 'BLANK' : marked,
        oldMarks: quartersToMarks(oldQ),
        newMarks: quartersToMarks(newQ),
        change: quartersToMarks(newQ - oldQ),
      });
    }
  }

  return {
    applicantId,
    sheetId: sheet.sheetId,
    imageKey: sheet.imageKey,
    shift: sheet.shift,
    keyVersions: {
      old: previous ? { keyVersionId: previous.key_version_id, version: previous.version, status: previous.status } : null,
      new: { keyVersionId: latest.key_version_id, version: latest.version, status: latest.status },
    },
    raw: { old: previous ? quartersToMarks(previous.quarters) : null, new: quartersToMarks(latest.quarters), change: previous ? quartersToMarks(latest.quarters - previous.quarters) : null },
    normalised: {
      old: normOld ? { normalisationVersionId: normOld.normalisation_version_id, version: normOld.version, mark: normOld.normalised_hundredths / 100 } : null,
      new: normNew ? { normalisationVersionId: normNew.normalisation_version_id, version: normNew.version, mark: normNew.normalised_hundredths / 100 } : null,
    },
    questionsChanged: questions,
  };
}
