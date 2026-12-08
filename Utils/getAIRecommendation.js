const generateText = require("./geminiText");

/*
  AI product search.
  Sends a SHORT list (id, name, category, price, stock, rating, description snippet) to Gemini
  and asks only for the matching product IDs, then returns the full product rows.
  Asking for IDs instead of whole products keeps the answer small and easy to parse.

  Signature kept as (req, res, UserPrompt, products) so the controller doesn't change.
  It never writes to `res`; on failure it throws and the controller falls back to SQL results.
*/
const getAIRecommendation = async (req, res, UserPrompt, products) => {
  const catalogue = products.map((p) => ({
    id: p.id,
    name: p.name,
    category: p.category,
    price: Number(p.price),
    stock: Number(p.stock),
    rating: Number(p.ratings || 0),
    about: String(p.description || "").slice(0, 160),
  }));

  const prompt = `You are the shopping assistant for Shop Mate, an online marketplace in Pakistan (prices in PKR).

A shopper asked: "${String(UserPrompt).slice(0, 300)}"

Here is the product catalogue as JSON:
${JSON.stringify(catalogue)}

Pick the products that best match what the shopper wants. Think about intent, not just exact words
(e.g. "gift for mom" can match jewellery, skincare, home decor). Respect any budget or price limit
in the request. Prefer in-stock products. Return at most 12, best match first.

Answer with ONLY a JSON array of the matching product "id" strings, nothing else.
Example: ["id-1","id-2"]. If nothing matches, answer [].`;

  const text = await generateText(prompt, { maxTokens: 600, temperature: 0.2 });

  // pull the first [...] out of the answer, even if the model added words or ```json fences
  const match = text.replace(/```json|```/g, "").match(/\[[\s\S]*\]/);
  if (!match) throw new Error("AI answer had no ID list");

  let ids;
  try {
    ids = JSON.parse(match[0]);
  } catch {
    throw new Error("AI answer was not valid JSON");
  }
  if (!Array.isArray(ids)) throw new Error("AI answer was not a list");

  const byId = new Map(products.map((p) => [String(p.id), p]));
  const picked = [];
  for (const id of ids) {
    const p = byId.get(String(id));
    if (p && !picked.includes(p)) picked.push(p);
  }

  return { success: true, products: picked };
};

module.exports = getAIRecommendation;