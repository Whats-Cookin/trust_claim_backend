import type { RequestView } from './index';

const exampleId = Number(process.env.LETTER_EXAMPLE_CLAIM);

export const letter: RequestView = {
  route: 'letter',
  claim: 'ENDORSES',
  stars: false,
  letter: true,
  about: 'PERSON',
  look: { paper: '#fafaf8', panel: '#e9eaec', mark: '#0090b8', tile: '#e3f2f7' },
  example: exampleId ? { claimId: exampleId } : undefined,
  words: {
    title: 'Recommendation',
    titleWord: 'letter',
    line: 'Digitally signed, for any application.',
    steps: [
      { icon: 'user', text: 'Enter your name and link' },
      { icon: 'send', text: 'Send the link you get to the person writing it' },
      { icon: 'letter', text: 'Their letter comes back to you' },
    ],
    name: 'Your name',
    link: 'A link to you',
    linkHint: 'LinkedIn, GitHub or your website',
    linkWrong: 'Enter a link, like linkedin.com/in/you',
    asked: 'Recommendation letter for {name}',
    effort: 'No account needed.',
    write: 'Your recommendation',
    subject: 'A recommendation letter for {name}',
    message: 'Would you write me a recommendation letter? You can do it on this page, and you don’t need an account.',
    messageWithFile: 'Would you sign my recommendation letter? It’s on this page, and you don’t need an account.',
    tell: 'I signed your recommendation letter.',
    one: 'letter',
    many: 'letters',
    yourself: 'Ask for a recommendation letter',
  },
  post: {
    title: 'Recommendation letter',
    description: 'Send a link to the person writing it. They write it on their letterhead or sign the PDF you have, and it comes back to you, digitally signed.',
  },
};
