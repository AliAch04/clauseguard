import {
  getGenerativeModel,
  InferenceMode,
  Schema,
  ThinkingLevel,
  type Part,
} from "firebase/ai";
import { ai } from "./firebase";

// Tried in order. If the first is busy/overloaded, the next one is used.
const CLOUD_MODELS = ["gemini-3.8-flash", "gemini-3.6-flash"];

// Give up on a stuck request after 45s (the SDK default is 180s).
const REQUEST_TIMEOUT_MS = 45_000;

// Photos are shrunk before upload: a 6 MB phone photo becomes ~300 KB.
const MAX_IMAGE_SIDE = 1800;
const MAX_PDF_BYTES = 14 * 1024 * 1024; // inline requests are limited to ~20 MB after base64

// The on-device model has a small context window; longer inputs go straight to the cloud.
const ON_DEVICE_MAX_CHARS = 7000;
// A PDF with fewer characters than this per page is treated as a scan (pictures only).
const MIN_CHARS_PER_PAGE = 40;

// Less "thinking" = much faster answers for this kind of extraction task.
const FAST_THINKING = { thinkingLevel: ThinkingLevel.LOW };

// --- Exported Types for your Colleague's React UI ---
export type RiskSeverity = "HIGH" | "MEDIUM" | "LOW";

export interface RedFlag {
  title: string;
  severity: RiskSeverity;
  clauseQuote: string;
  plainEnglish: string;
}

export interface ClauseAnalysis {
  summary: string;
  overallRisk: RiskSeverity;
  redFlags: RedFlag[];
}

export interface ScanResult {
  analysis: ClauseAnalysis;
  source: string; // "on_device" | "in_cloud" | "unknown"
}

// Structured JSON Schema for Firebase AI Logic
const clauseAnalysisSchema = Schema.object({
  properties: {
    summary: Schema.string({
      description: "A 1-2 sentence plain-English summary of the document or clause.",
    }),
    overallRisk: Schema.enumString({
      enum: ["HIGH", "MEDIUM", "LOW"],
      description: "Overall risk level for the signer.",
    }),
    redFlags: Schema.array({
      items: Schema.object({
        properties: {
          title: Schema.string({
            description: "Short label, e.g. 'Auto-Renewal Trap' or 'Broad IP Transfer'.",
          }),
          severity: Schema.enumString({
            enum: ["HIGH", "MEDIUM", "LOW"],
          }),
          clauseQuote: Schema.string({
            description: "Brief snippet or paraphrase of the problematic wording.",
          }),
          plainEnglish: Schema.string({
            description: "Clear explanation of what this means for the signer.",
          }),
        },
      }),
    }),
  },
});

// Helper: read the text of a PDF directly in the browser (fast, private, no upload).
// Returns null if the PDF is a scan/picture, so the caller can send the file instead.
async function extractPdfText(file: Blob): Promise<string | null> {
  try {
    const pdfjs = await import("pdfjs-dist");
    const { default: workerUrl } = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

    const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
    const doc = await task.promise;
    const pageCount = doc.numPages;
    const pages: string[] = [];
    for (let n = 1; n <= pageCount; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      pages.push(
        content.items
          .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : " ") : ""))
          .join("")
          .trim()
      );
    }
    await task.destroy();

    const text = pages.join("\n\n").replace(/[ \t]+/g, " ").trim();
    return text.length >= MIN_CHARS_PER_PAGE * pageCount ? text : null;
  } catch {
    return null; // unreadable/encrypted PDF -> fall back to sending the file
  }
}

// Helper: shrink large images (JPEG/PNG) before sending them to the cloud
async function prepareFile(file: File): Promise<Blob> {
  if (file.type === "application/pdf") {
    if (file.size > MAX_PDF_BYTES) {
      throw new Error("This PDF is too large (max ~14 MB). Try a smaller file or scan fewer pages.");
    }
    return file;
  }
  if (!file.type.startsWith("image/")) return file;

  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size < 700 * 1024) {
      bitmap.close();
      return file;
    }
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      bitmap.close();
      return file;
    }
    ctx.fillStyle = "#ffffff"; // PNG transparency -> white background
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.82)
    );
    return blob && blob.size < file.size ? blob : file;
  } catch {
    return file; // if anything goes wrong, just send the original
  }
}

// Helper: Convert a file/blob to a Firebase AI Part
async function fileToGenerativePart(file: Blob): Promise<Part> {
  const base64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve((reader.result as string).split(",")[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });

  return {
    type: "inlineData",
    inlineData: { data: base64, mimeType: file.type },
  };
}

// Auth/validation errors will not be fixed by trying another model
function isRetryable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return !/\[(400|401|403)\b/.test(msg);
}

// Helper: Safely parse JSON even if the on-device model adds ```json fences
function parseAnalysisJSON(rawText: string): ClauseAnalysis {
  const cleaned = rawText
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(cleaned) as ClauseAnalysis;
  } catch {
    // Graceful fallback if local model returns plain text
    return {
      summary: rawText,
      overallRisk: "MEDIUM",
      redFlags: [],
    };
  }
}

/**
 * 1. SCAN CLAUSE (Hybrid: On-Device First, Cloud Fallback)
 * Returns typed JSON for easy rendering of severity badges and cards.
 */
export async function scanContractClause(input: {
  text?: string;
  file?: File;
}): Promise<ScanResult> {
  const prompt = `You are ClauseGuard, a contract analyzer.
Analyze the provided contract text or document for red flags (auto-renewals, hidden fees, IP transfer, liability waivers, unfair termination).
Respond ONLY with valid JSON matching this exact structure:
{
  "summary": "1-2 sentence plain-English summary",
  "overallRisk": "HIGH" | "MEDIUM" | "LOW",
  "redFlags": [
    {
      "title": "Short title",
      "severity": "HIGH" | "MEDIUM" | "LOW",
      "clauseQuote": "Relevant snippet",
      "plainEnglish": "Plain-English explanation"
    }
  ]
}`;

  const parts: (string | Part)[] = [prompt];
  let totalChars = 0;
  let sendsFile = false;

  if (input.text) {
    parts.push(input.text);
    totalChars += input.text.length;
  }

  if (input.file) {
    // Text PDFs: read the text here instead of uploading the whole file.
    const pdfText = input.file.type === "application/pdf" ? await extractPdfText(input.file) : null;
    if (pdfText) {
      parts.push(`Document text:\n${pdfText}`);
      totalChars += pdfText.length;
    } else {
      if (input.file.type === "application/pdf" && !navigator.onLine) {
        throw new Error(
          "This PDF looks like a scan (pictures only) and needs Gemini Cloud. Reconnect to the internet, or scan a photo/text snippet locally."
        );
      }
      parts.push(await fileToGenerativePart(await prepareFile(input.file)));
      sendsFile = true;
    }
  }

  // On-device is only tried for short text or a small image; PDFs and long text go to the cloud.
  const canUseOnDevice =
    totalChars <= ON_DEVICE_MAX_CHARS && !(sendsFile && input.file?.type === "application/pdf");

  let lastError: unknown;
  for (let i = 0; i < CLOUD_MODELS.length; i++) {
    try {
      const model = getGenerativeModel(
        ai,
        {
          // First try: on-device if possible. Retries go straight to the cloud.
          mode:
            i === 0 && canUseOnDevice
              ? InferenceMode.PREFER_ON_DEVICE
              : InferenceMode.ONLY_IN_CLOUD,
          inCloudParams: {
            model: CLOUD_MODELS[i],
            generationConfig: {
              responseMimeType: "application/json",
              responseSchema: clauseAnalysisSchema,
              thinkingConfig: FAST_THINKING,
            },
          },
        },
        { timeout: REQUEST_TIMEOUT_MS }
      );
      const result = await model.generateContent(parts);
      return {
        analysis: parseAnalysisJSON(result.response.text()),
        // "on_device" or "in_cloud" so the UI can display a privacy badge
        source: result.response.inferenceSource ?? "unknown",
      };
    } catch (err) {
      lastError = err;
      if (!isRetryable(err)) throw err;
    }
  }
  throw lastError;
}

/**
 * 2. NEGOTIATE / COUNTER-DRAFT (Explicit Cloud Escalation)
 */
export async function draftCounterProposal(
  clauseText: string,
  context: string
): Promise<string> {
  const prompt = `Context: ${context}
Original Clause:
"${clauseText}"

Draft a polite, formal redline counter-proposal that protects the signer and aligns with standard fair market norms.`;

  let lastError: unknown;
  for (const name of CLOUD_MODELS) {
    try {
      const model = getGenerativeModel(
        ai,
        {
          mode: InferenceMode.ONLY_IN_CLOUD,
          inCloudParams: { model: name, generationConfig: { thinkingConfig: FAST_THINKING } },
        },
        { timeout: REQUEST_TIMEOUT_MS }
      );
      const result = await model.generateContent(prompt);
      return result.response.text();
    } catch (err) {
      lastError = err;
      if (!isRetryable(err)) throw err;
    }
  }
  throw lastError;
}