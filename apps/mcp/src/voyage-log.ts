// A count of what this process asks of Voyage, taken at the request itself and not from any
// setting, so that the agent benchmark can show that nothing was sent. One JSON line each.
import { appendFileSync } from 'node:fs';

export function countVoyageRequests(file: string) {
  const note = (line: object) => appendFileSync(file, `${JSON.stringify(line)}\n`);
  note({ counting: true });
  const send = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!url.hostname.endsWith('voyageai.com')) return send(input, init);
    note({ request: true });
    const response = await send(input, init);
    if (response.ok) {
      const { model } = JSON.parse(String(init?.body)) as { model: string };
      const { usage } = await response.clone().json() as { usage?: { total_tokens?: number } };
      note({ model, tokens: usage?.total_tokens ?? null });
    }
    return response;
  };
}
