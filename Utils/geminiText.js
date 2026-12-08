/*
  Small Gemini helper that returns plain text.
  Uses the same GEMINI_API_KEY as getAIRecommendation.
  Model can be changed with GEMINI_MODEL in .env (default: gemini-2.0-flash).
*/
const generateText = async (prompt, { maxTokens = 400, temperature = 0.7 } = {}) => {
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    const e = new Error("AI is not configured on the server (GEMINI_API_KEY missing)");
    e.statusCode = 500;
    throw e;
  }
  const model = process.env.GEMINI_MODEL || "gemini-2.0-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: maxTokens, temperature },
    }),
  });
  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    console.error("Gemini error:", data?.error?.message || response.status);
    const e = new Error(
      response.status === 429
        ? "AI is busy right now. Please try again in a minute."
        : response.status === 404
          ? `AI model "${model}" was not found. Set GEMINI_MODEL in .env (e.g. gemini-2.5-flash).`
          : response.status === 400 || response.status === 403
            ? "AI key was rejected. Check GEMINI_API_KEY in .env."
            : "AI is not available right now. Please try again.",
    );
    e.statusCode = 502;
    throw e;
  }

  const text = (data?.candidates?.[0]?.content?.parts || [])
    .map((p) => p.text || "")
    .join("")
    .trim();
  if (!text) {
    const e = new Error("AI returned an empty answer. Please try again.");
    e.statusCode = 502;
    throw e;
  }
  return text;
};

module.exports = generateText;