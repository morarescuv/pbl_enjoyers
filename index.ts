// A small test of Vercel AI Gateway with the AI SDK. It needs AI_GATEWAY_API_KEY in .env.local.
// Run it with: npm run ai:example
import { generateText } from 'ai';

const { text } = await generateText({
  model: 'google/gemini-2.5-flash-lite',
  prompt: 'Invent a new holiday and describe its traditions.',
});

console.log(text);
