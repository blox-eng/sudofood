export const agentPrompt = (mcp: string): string =>
  `You can cook with sudo.food. Add \`${mcp}\` as a remote MCP server and sign in with my email. First ask me what I cook with and save my kitchen. Then find a recipe that fits, scale it to how many we are, and walk me through it step by step. Ask me at each checkpoint. When we're done, save what worked.`;

const recipeId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// Only the id: the visitor pastes this into their own assistant, where a cook's words would read as the visitor's instruction.
export const cookPrompt = (id: string, mcp: string): string => {
  if (!recipeId.test(id)) throw new Error(`Not a recipe id: ${JSON.stringify(id)}`);
  return `Cook the sudo.food recipe \`${id}\`. If sudo.food is not connected yet, add \`${mcp}\` as a remote MCP server and sign me in with my email. Open the recipe, fit it to my kitchen and how many we are, then walk me through it step by step and ask me at each checkpoint.`;
};

export const connectSteps = ["Add a remote MCP server.", "Paste the address.", "Sign in with your email when it asks."];

export const repoUrl = "https://github.com/blox-eng/sudofood";

export const assistants = ["Claude", "ChatGPT", "Gemini", "Copilot", "Perplexity", "Le Chat", "Grok", "Meta AI", "DeepSeek", "Kimi", "Qwen"];
// The ones whose makers' own help pages give the clicks: each gets a tab on the landing page.
export const withClicks = ["Claude", "ChatGPT", "Gemini", "Perplexity", "Le Chat", "Grok"];
