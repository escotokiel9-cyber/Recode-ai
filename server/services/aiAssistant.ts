import { GoogleGenAI, Type } from '@google/genai';
import type { AIExplainResponse, JobRecord } from '../../src/types.ts';
import { readWorkspaceFile } from './explorer.ts';

const DEFAULT_MODEL = 'gemini-4-hydrogen';

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets to enable AI code explanation.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export interface ExplainInput {
  job: JobRecord;
  outputDir: string;
  mode: 'explain_file' | 'architecture' | 'report' | 'question';
  filePath?: string;
  question?: string;
}

export async function generateCodeExplanation(input: ExplainInput): Promise<AIExplainResponse> {
  const ai = getGeminiClient();

  let fileExcerpt = '';
  let fileMeta = 'None (workspace-level summary requested)';
  if (input.filePath) {
    const fileData = readWorkspaceFile(input.outputDir, input.filePath, 28 * 1024);
    fileMeta = `${fileData.path} (language: ${fileData.language}, size: ${fileData.size} bytes, reconstructed: ${fileData.reconstructed})`;
    fileExcerpt = fileData.content.slice(0, 18000);
  }

  const modeInstructions: Record<ExplainInput['mode'], string> = {
    explain_file:
      'Explain the selected file, its classes/methods/symbols, how components interact, and notable APIs.',
    architecture:
      'Summarize the overall application architecture based on the detected format, languages, libraries, warnings, and selected file context.',
    report:
      'Generate a concise, structured technical reverse-engineering report covering structure, key components, libraries, limitations, and static indicators.',
    question: `Answer the user's specific question directly: ${input.question || 'Describe this artifact.'}`,
  };

  const systemInstruction = [
    'You are ReCode AI, a senior reverse-engineering and static analysis assistant.',
    'Keep explanations factual, concise, and developer-focused.',
    'IMPORTANT RULES:',
    '1. Never claim that reconstructed bytecode stubs or decompiled files are identical to original developer source code.',
    '2. Strictly separate CONFIRMED FINDINGS (explicitly visible in the provided code, headers, manifest, symbols, or job metrics) from EDUCATED GUESSES (inferred intent, likely behavior, or architectural hypotheses).',
    '3. If statement-level method bodies are missing (structural reconstruction only), state that clearly instead of inventing logic.',
    '4. Do not invent exploitation instructions or vulnerability weaponization; focus strictly on understanding, documentation, and defensive code comprehension.',
  ].join('\n');

  const prompt = [
    `Task Mode: ${input.mode}`,
    `Instruction: ${modeInstructions[input.mode]}`,
    '',
    '=== Workspace Artifact Metadata ===',
    `Filename: ${input.job.filename}`,
    `File Size: ${input.job.file_size} bytes`,
    `SHA-256: ${input.job.sha256}`,
    `Detected Format: ${input.job.metrics.detected_format} (${input.job.metrics.format_confidence})`,
    `Languages: ${input.job.metrics.languages_detected.join(', ') || 'None'}`,
    `Counts: ${input.job.metrics.recovered_files} recovered files, ${input.job.metrics.class_count} classes/symbols, ${input.job.metrics.library_count} libraries`,
    `Libraries (sample): ${input.job.metrics.libraries.slice(0, 30).join(', ') || 'None'}`,
    `Warnings: ${input.job.metrics.warnings.slice(0, 10).join(' | ') || 'None'}`,
    `Static Findings: ${input.job.metrics.security_findings.map((f) => `[${f.severity}] ${f.title}: ${f.detail}`).slice(0, 10).join(' | ') || 'None'}`,
    '',
    `=== Selected File: ${fileMeta} ===`,
    fileExcerpt ? fileExcerpt : '(No file excerpt attached)',
  ].join('\n');

  const response = await ai.models.generateContent({
    model: DEFAULT_MODEL,
    contents: prompt,
    config: {
      systemInstruction,
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          summary: {
            type: Type.STRING,
            description: 'Concise 2-4 sentence executive summary of the analysis.',
          },
          confirmed_findings: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: 'Facts explicitly verified from the provided code, symbols, headers, or metrics.',
          },
          educated_guesses: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: 'Reasoned inferences, likely roles, or hypotheses that are not directly proven by static artifacts.',
          },
          key_functions: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                name: { type: Type.STRING },
                role: { type: Type.STRING },
              },
            },
            description: 'Notable classes, methods, or symbols observed and their role.',
          },
        },
      },
    },
  });

  const rawText = (response.text ?? '').trim();
  if (!rawText) {
    throw new Error('Gemini returned an empty response. Please try again.');
  }

  const parsed = JSON.parse(rawText) as {
    summary?: string;
    confirmed_findings?: string[];
    educated_guesses?: string[];
    key_functions?: Array<{ name?: string; role?: string }>;
  };

  return {
    mode: input.mode,
    model: DEFAULT_MODEL,
    summary: parsed.summary ?? 'Analysis complete.',
    confirmed_findings: Array.isArray(parsed.confirmed_findings) ? parsed.confirmed_findings : [],
    educated_guesses: Array.isArray(parsed.educated_guesses) ? parsed.educated_guesses : [],
    key_functions: Array.isArray(parsed.key_functions)
      ? parsed.key_functions
          .filter((kf) => kf && typeof kf.name === 'string')
          .map((kf) => ({ name: kf.name!, role: kf.role ?? '' }))
      : [],
  };
}
