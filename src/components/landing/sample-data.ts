import { FREE_LIBRARY_LIMIT } from '@/lib/plans';

/**
 * Sample content for the landing-page previews. Entirely made up: no real
 * people, accounts or posts, and nothing from anyone's library.
 *
 * Every handle contains a dot, which X does not allow in usernames, so none of
 * them can belong to a real X account. Avatars are initials, never images.
 */

export interface SampleAuthor {
  name: string;
  handle: string;
  initials: string;
}

const AUTHORS = {
  margin: { name: 'Margin Notes', handle: 'margin.notes', initials: 'MN' },
  kitchen: { name: 'Weeknight Kitchen', handle: 'weeknight.kitchen', initials: 'WK' },
  studio: { name: 'Two-Person Studio', handle: 'two.person.studio', initials: 'TP' },
  ledger: { name: 'Pricing Notebook', handle: 'pricing.notebook', initials: 'PN' },
  shop: { name: 'Small Shop Diary', handle: 'small.shop.diary', initials: 'SS' },
} satisfies Record<string, SampleAuthor>;

/** The sample library is a Free one: exactly the free plan's size. */
export const SAMPLE_LIBRARY = {
  total: FREE_LIBRARY_LIMIT,
  topicCount: 9,
  topics: [
    { name: 'Design & UX', count: 41, hint: 'Why the best settings screen is the one you never need' },
    { name: 'AI & Machine Learning', count: 37, hint: 'Testing a model on your own data, in plain English' },
    { name: 'Startups', count: 29, hint: 'How a two-person team priced its first product' },
    { name: 'Cooking', count: 24, hint: 'Twenty-minute one-pan dinners for weeknights' },
    { name: 'Personal Finance', count: 19, hint: 'Index funds explained without the jargon' },
  ],
};

export const SAMPLE_TOPIC = {
  name: 'Design & UX',
  count: 41,
  summary:
    'Most of what you saved here is about restraint: fewer settings, better defaults, and type doing the work instead of decoration. A smaller thread collects onboarding flows you wanted to borrow.',
  post: {
    author: AUTHORS.margin,
    date: 'Mar 12',
    text: 'Every setting is a decision you didn’t make. Before adding a toggle, ask which default would make it unnecessary.',
  },
};

export const SAMPLE_READ = {
  position: 2,
  of: 5,
  topic: 'Cooking',
  date: 'Posted Mar 3',
  author: AUTHORS.kitchen,
  text: 'Sheet-pan gnocchi with cherry tomatoes and feta. Twenty-five minutes, one tray, almost no washing up. Full method below.',
};

export const SAMPLE_ASK = {
  question: 'What have I saved about pricing a first product?',
  // [n] marks a citation chip, the way the real answer renders them.
  answer: [
    'Your saves keep coming back to three ideas: ',
    { strong: 'charge from the first week' },
    ', [1] ',
    { strong: 'keep to plans you can explain in one sentence' },
    ', [2] and ',
    { strong: 'try new prices on new customers first' },
    '. [3]',
  ] as Array<string | { strong: string }>,
  sources: [
    { n: 1, author: AUTHORS.studio, text: 'We charged from week one. Ten paying customers taught us more than a thousand signups.' },
    { n: 2, author: AUTHORS.ledger, text: 'If your pricing page needs an FAQ to explain the plans, you have too many plans.' },
    { n: 3, author: AUTHORS.shop, text: 'Existing customers keep their price. Test the new one on people who haven’t paid yet.' },
  ],
};
