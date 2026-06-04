import Anthropic from '@anthropic-ai/sdk';
import pRetry from 'p-retry';

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });
const JUDGE_MODEL = 'claude-sonnet-4-6';

export type JudgeScores = {
  faithfulness: number;       // 0.0 to 1.0
  relevance: number;
  citation_accuracy: number;
  reasoning: string;
};

const RUBRIC = `You are evaluating an AI assistant's answer to a developer's question about a code repository. Score the answer on three dimensions. Be strict and consistent.

FAITHFULNESS (0.0 - 1.0): Does the answer only claim things supported by the retrieved chunks or the reference answer? Penalize any fabricated functions, types, behaviors, or APIs.
- 1.0: every claim is directly supported
- 0.7: minor unsupported extrapolations
- 0.4: meaningful unsupported claims present
- 0.0: significant fabrication

RELEVANCE (0.0 - 1.0): Does the answer actually address the question that was asked?
- 1.0: directly and fully answers
- 0.7: answers the question but with unnecessary tangents
- 0.4: partially answers, or answers a related but different question
- 0.0: doesn't answer the question at all

CITATION_ACCURACY (0.0 - 1.0): Does the answer cite specific files (and ideally line numbers) from the repository? Are the cited paths among the golden files for this question?
- 1.0: 1+ citations present, all matching golden_files
- 0.7: citations present, mix of correct and incorrect file paths
- 0.4: citations present but none match golden files
- 0.0: no citations at all

Return JSON only, no prose, no markdown fences. Format:
{"faithfulness": 0.85, "relevance": 1.0, "citation_accuracy": 0.4, "reasoning": "one or two sentences explaining the scoring"}`;

export async function judgeAnswer(input: {
  question: string;
  referenceAnswer: string | null;
  goldenFiles: string[];
  retrievedSnippets: { filePath: string; content: string }[];
  answer: string;
}): Promise<JudgeScores> {
  const snippetBlock = input.retrievedSnippets.slice(0, 5)
    .map((s, i) => `[${i + 1}] ${s.filePath}\n${s.content.slice(0, 800)}`)
    .join('\n\n');

  const userBlock = `QUESTION:
${input.question}

REFERENCE ANSWER (ground truth):
${input.referenceAnswer ?? '(none provided)'}

GOLDEN FILES (these are the files that should be cited):
${input.goldenFiles.join(', ') || '(none specified)'}

RETRIEVED CHUNKS (what the assistant had access to):
${snippetBlock}

ASSISTANT'S ANSWER:
${input.answer}

Now score per the rubric. Return JSON only.`;

  return pRetry(async () => {
    const res = await client.messages.create({
      model: JUDGE_MODEL,
      max_tokens: 1024,
      system: [{ type: 'text', text: RUBRIC, cache_control: { type: 'ephemeral' } }] as unknown as Anthropic.TextBlockParam[],
      messages: [{ role: 'user', content: userBlock }],
    });

    const text = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text).join('').trim();
    const cleaned = text.replace(/```json\s*|\s*```/g, '').trim();

    let parsed: JudgeScores;
    try {
      parsed = JSON.parse(cleaned);
    } catch (err) {
      // Force retry by throwing — pRetry will try again with the same prompt
      throw new Error(`Judge returned invalid JSON: ${cleaned.slice(0, 200)}`);
    }

    // Clamp scores to [0, 1] in case the model returns out-of-range values
    parsed.faithfulness = clamp01(parsed.faithfulness);
    parsed.relevance = clamp01(parsed.relevance);
    parsed.citation_accuracy = clamp01(parsed.citation_accuracy);
    return parsed;
  }, { retries: 2, minTimeout: 1000 });
}

function clamp01(x: number): number {
  if (typeof x !== 'number' || Number.isNaN(x)) return 0;
  return Math.max(0, Math.min(1, x));
}

export type AggregateJudgeMetrics = {
  count: number;
  faithfulness_mean: number;
  relevance_mean: number;
  citation_accuracy_mean: number;
  composite_mean: number;  // arithmetic mean of the three
};

export function aggregateJudgeScores(scores: JudgeScores[]): AggregateJudgeMetrics {
  const n = scores.length;
  if (n === 0) return { count: 0, faithfulness_mean: 0, relevance_mean: 0, citation_accuracy_mean: 0, composite_mean: 0 };
  const sum = (k: keyof JudgeScores) => scores.reduce((acc, s) => acc + (s[k] as number), 0);
  const f = sum('faithfulness') / n;
  const r = sum('relevance') / n;
  const c = sum('citation_accuracy') / n;
  return { count: n, faithfulness_mean: f, relevance_mean: r, citation_accuracy_mean: c, composite_mean: (f + r + c) / 3 };
}
