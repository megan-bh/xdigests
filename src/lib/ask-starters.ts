/**
 * Ask's starter questions, built from the person's own library instead of a
 * fixed list: their biggest topics and the tools their saves mention most.
 * Pure — the page loads topics and entities and passes them in.
 */

export interface StarterTopic {
  name: string;
  count: number;
}

export interface StarterEntity {
  name: string;
  type: string;
  mention_count: number;
}

const GENERIC = [
  'What are the most useful ideas I’ve saved?',
  'Which tools keep coming up in my bookmarks?',
  'Where do the people I follow disagree?',
];

export function buildStarters(topics: StarterTopic[], entities: StarterEntity[] = [], max = 4): string[] {
  const top = topics
    .filter((t) => t.count > 0)
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .map((t) => t.name);
  const tool = entities.find((e) => e.type === 'tool' && e.mention_count >= 2)?.name;

  const out: string[] = [];
  if (top[0]) out.push(`What are the big ideas in my ${top[0]} saves?`);
  if (tool) out.push(`What do my bookmarks say about ${tool}?`);
  if (top[1]) out.push(`Where do people disagree about ${top[1]}?`);
  if (top[2]) out.push(`What’s worth trying from my ${top[2]} saves?`);
  if (top[0] && out.length < max) out.push(`What should I read first about ${top[0]}?`);
  for (const g of GENERIC) {
    if (out.length >= max) break;
    out.push(g);
  }
  return out.slice(0, max);
}
