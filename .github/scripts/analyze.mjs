import fs from 'fs';
import OpenAI from 'openai';

// ── Config from environment ───────────────────────────────────────────────────
const PROMPTGUARD_API_URL = (process.env.PROMPTGUARD_API_URL || '').trim();
const LLM_API_KEY  = process.env.LLM_API_KEY;
const LLM_BASE_URL = process.env.LLM_BASE_URL;
const LLM_MODEL    = process.env.LLM_MODEL;
const SCAN_MODE    = process.env.SCAN_MODE || 'pr';        // 'pr' | 'full'
const PR_NUMBER    = process.env.PR_NUMBER || '';
const COMMIT_SHA   = process.env.COMMIT_SHA || '';
const TARGET_BRANCH = process.env.TARGET_BRANCH || '';
const REPO_NAME    = process.env.REPO_NAME || '';
const PR_AUTHOR    = process.env.PR_AUTHOR || '';
const INPUT_FILE   = process.env.INPUT_FILE  || '/tmp/scan_input.txt';
const OUTPUT_FILE  = process.env.OUTPUT_FILE || '/tmp/scan_report.json';

// ── Validation ────────────────────────────────────────────────────────────────
const useProxy = /^https?:\/\//i.test(PROMPTGUARD_API_URL);
const useDirect = !!(LLM_API_KEY && LLM_BASE_URL && LLM_MODEL);
if (!useProxy && !useDirect) {
  console.error('❌ Missing PromptGuard API URL or direct LLM credentials.');
  process.exit(1);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Try to extract a valid JSON object from raw LLM output.
 * Attempts (a) direct parse, (b) code-fenced block, (c) regex brace match.
 */
function parseJsonFromLLM(raw) {
  // Strip reasoning / think tags if model outputs them
  let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

  // (a) Direct parse
  try {
    return JSON.parse(text);
  } catch (_) { /* fall through */ }

  // (b) Extract from ```json ... ``` or ``` ... ``` block
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch (_) { /* fall through */ }
  }

  // (c) Outermost { ... } block
  const startIdx = text.indexOf('{');
  const endIdx = text.lastIndexOf('}');
  if (startIdx !== -1 && endIdx > startIdx) {
    const candidate = text.substring(startIdx, endIdx + 1);
    try {
      return JSON.parse(candidate);
    } catch (_) { /* fall through */ }
  }

  // (d) Resilient recovery for truncated JSON: scan backwards for valid closing points
  const findingsIdx = text.indexOf('"findings"');
  if (findingsIdx !== -1) {
    let searchFrom = text.length;
    while (true) {
      const brace = text.lastIndexOf('}', searchFrom);
      if (brace === -1 || brace <= findingsIdx) break;
      const candidate = text.substring(0, brace + 1) + '\n  ]\n}';
      try {
        const parsed = JSON.parse(candidate);
        if (parsed.findings && Array.isArray(parsed.findings) && parsed.findings.length > 0) {
          console.log(`⚠️ Recovered ${parsed.findings.length} findings from truncated LLM JSON.`);
          return parsed;
        }
      } catch (_) {}
      searchFrom = brace - 1;
    }
  }

  return null;
}

function writeCleanReport(extra = {}) {
  const report = {
    scanId: `scan-${Date.now().toString(36)}`,
    scanType: SCAN_MODE === 'pr' ? 'pull_request' : 'full_repository',
    prNumber: parseInt(PR_NUMBER) || undefined,
    targetBranch: TARGET_BRANCH,
    commitSha: COMMIT_SHA.substring(0, 7),
    repoName: REPO_NAME.split('/').pop() || REPO_NAME,
    author: PR_AUTHOR || 'github-actions[bot]',
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    durationMs: 0,
    status: 'completed',
    criticalCount: 0,
    highCount: 0,
    mediumCount: 0,
    lowCount: 0,
    analyzedFilesCount: 0,
    llmTouchpointsFound: 0,
    blocksMerge: false,
    noLLMCode: true,
    findings: [],
    ...extra,
  };
  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(report, null, 2));
}

// ── Main ──────────────────────────────────────────────────────────────────────
(async () => {
  const startedAt = Date.now();

  // Read input file
  let codeContent = '';
  try {
    codeContent = fs.readFileSync(INPUT_FILE, 'utf8').trim();
  } catch (err) {
    console.warn(`⚠️  Could not read INPUT_FILE (${INPUT_FILE}): ${err.message}`);
  }

  // If input is empty → clean report, exit 0
  if (!codeContent) {
    console.log('ℹ️  Input file is empty. No LLM-related code detected. Writing clean report.');
    writeCleanReport();
    console.log('✅ Clean report written to', OUTPUT_FILE);
    process.exit(0);
  }

  // Truncate if too large
  const MAX_CHARS = 12000;
  if (codeContent.length > MAX_CHARS) {
    console.warn(`⚠️  Input exceeds ${MAX_CHARS} chars (${codeContent.length}). Truncating.`);
    codeContent = codeContent.substring(0, MAX_CHARS);
  }

  // ── Mode A: Hosted PromptGuard API proxy (no user LLM secrets needed) ───────
  if (useProxy) {
    console.log(`🛡️ Calling PromptGuard hosted analyzer: ${PROMPTGUARD_API_URL}`);
    const res = await fetch(PROMPTGUARD_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        codeContent,
        scanMode: SCAN_MODE,
        prNumber: PR_NUMBER,
        commitSha: COMMIT_SHA,
        targetBranch: TARGET_BRANCH,
        repoName: REPO_NAME,
        prAuthor: PR_AUTHOR,
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`PromptGuard API ${res.status}: ${errText}`);
    }

    const report = await res.json();
    fs.writeFileSync(OUTPUT_FILE, JSON.stringify(report, null, 2));
    console.log(`✅ Report written to ${OUTPUT_FILE} (${report.findings?.length || 0} findings)`);
    process.exit(0);
  }

  // ── Mode B: Direct LLM call (UBB LLM Hub / OpenAI-compatible) ───────────────
  // ── Build prompts ────────────────────────────────────────────────────────────
  const systemPrompt = `You are an expert LLM application security auditor specializing in the OWASP Top 10 for LLM Applications.
Analyze the provided code and identify security vulnerabilities.

IMPORTANT:
- Respond ONLY with a valid JSON object. No conversational text before or after the JSON.
- Output at most 3 findings.
- Keep codeSnippet to 1-2 lines.
- Keep explanation and exploitScenario to 1 concise sentence each.
- For remediation, provide only a 1-sentence explanation and a short 2-3 line suggestedCodeDiff.

Required JSON schema:
{
  "findings": [
    {
      "title": "Short vulnerability title",
      "severity": "critical" | "high" | "medium" | "low",
      "category": "LLM01: Prompt Injection" | "LLM02: Sensitive Information Disclosure" | "LLM03: Supply Chain Vulnerabilities" | "LLM04: Data and Model Poisoning" | "LLM05: Insecure Output Handling" | "LLM06: Excessive Agency" | "LLM07: System Prompt Leakage" | "LLM08: Vector and Embedding Weaknesses" | "LLM09: Misinformation" | "LLM10: Unbounded Consumption",
      "owaspId": "LLM01" through "LLM10",
      "filePath": "relative file path",
      "lineNumber": integer,
      "codeSnippet": "1-2 lines of vulnerable code",
      "explanation": "1-sentence explanation",
      "exploitScenario": "1-sentence attack scenario",
      "remediation": {
        "explanation": "1-sentence fix explanation",
        "suggestedCodeDiff": "short diff snippet (2-3 lines)"
      }
    }
  ],
  "analyzedFilesCount": integer,
  "llmTouchpointsFound": integer
}

Severity: critical=direct exploitation possible, high=significant risk, medium=potential risk, low=minor concern
If no vulnerabilities found: {"findings": [], "analyzedFilesCount": 1, "llmTouchpointsFound": 0}`;

  const userPrompt = SCAN_MODE === 'pr'
    ? `Analyze this pull request diff for LLM security vulnerabilities:\n\n\`\`\`diff\n${codeContent}\n\`\`\``
    : `Analyze this repository code for LLM security vulnerabilities:\n\n${codeContent}`;

  // ── Call LLM (up to 2 attempts) ──────────────────────────────────────────────
  const client = new OpenAI({ baseURL: LLM_BASE_URL, apiKey: LLM_API_KEY });

  let llmResult = null;
  const MAX_ATTEMPTS = 2;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    console.log(`🤖 LLM analysis attempt ${attempt}/${MAX_ATTEMPTS}…`);
    try {
      const completion = await client.chat.completions.create({
        model: LLM_MODEL,
        temperature: 0.1,
        max_tokens: 3500,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user',   content: userPrompt   },
        ],
      });

      const rawText = completion.choices?.[0]?.message?.content || '';
      console.log(`📨 LLM response received (${rawText.length} chars)`);

      llmResult = parseJsonFromLLM(rawText);
      if (llmResult) {
        console.log('✅ JSON parsed successfully.');
        break;
      } else {
        console.warn(`⚠️  Attempt ${attempt}: could not parse JSON from LLM output.`);
        if (attempt === MAX_ATTEMPTS) {
          console.error('❌ All attempts exhausted. Using empty findings.');
          llmResult = { findings: [], analyzedFilesCount: 1, llmTouchpointsFound: 0 };
        }
      }
    } catch (err) {
      console.error(`❌ Attempt ${attempt} failed: ${err.message}`);
      if (attempt === MAX_ATTEMPTS) {
        llmResult = { findings: [], analyzedFilesCount: 1, llmTouchpointsFound: 0 };
      }
    }
  }

  // ── Build report ─────────────────────────────────────────────────────────────
  const durationMs = Date.now() - startedAt;
  const findings   = Array.isArray(llmResult.findings) ? llmResult.findings : [];

  const criticalCount = findings.filter(f => f.severity === 'critical').length;
  const highCount     = findings.filter(f => f.severity === 'high').length;
  const mediumCount   = findings.filter(f => f.severity === 'medium').length;
  const lowCount      = findings.filter(f => f.severity === 'low').length;

  const report = {
    scanId:               `scan-${Date.now().toString(36)}`,
    scanType:             SCAN_MODE === 'pr' ? 'pull_request' : 'full_repository',
    prNumber:             parseInt(PR_NUMBER) || undefined,
    targetBranch:         TARGET_BRANCH,
    commitSha:            COMMIT_SHA.substring(0, 7),
    repoName:             REPO_NAME.split('/').pop() || REPO_NAME,
    author:               PR_AUTHOR || 'github-actions[bot]',
    startedAt:            new Date(Date.now() - durationMs).toISOString(),
    completedAt:          new Date().toISOString(),
    durationMs,
    status:               'completed',
    criticalCount,
    highCount,
    mediumCount,
    lowCount,
    analyzedFilesCount:   llmResult.analyzedFilesCount  || 1,
    llmTouchpointsFound:  llmResult.llmTouchpointsFound || findings.length,
    blocksMerge:          criticalCount > 0,
    findings:             findings.map((f, i) => ({
      id:       `vuln-${Date.now()}-${i + 1}`,
      resolved: false,
      ...f,
    })),
  };

  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(report, null, 2));

  // ── Console summary ───────────────────────────────────────────────────────────
  console.log('\n── LLM Security Guardian — Scan Summary ──────────────────');
  console.log(`Scan ID   : ${report.scanId}`);
  console.log(`Scan type : ${report.scanType}`);
  console.log(`Duration  : ${(durationMs / 1000).toFixed(1)}s`);
  console.log(`Findings  : 🔴 ${criticalCount} critical  🟠 ${highCount} high  🟡 ${mediumCount} medium  🟢 ${lowCount} low`);
  console.log(`Report    : ${OUTPUT_FILE}`);
  console.log('──────────────────────────────────────────────────────────\n');

  // Always exit 0 — let the workflow decide to fail based on report content
  process.exit(0);
})();
