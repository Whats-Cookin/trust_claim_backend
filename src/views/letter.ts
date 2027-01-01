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
      { icon: 'send', text: 'Send your link to the person writing it' },
      { icon: 'letter', text: 'Their letter shows up here' },
    ],
    name: 'Your name',
    link: 'A link to you',
    linkHint: 'Your profile or website',
    linkWrong: 'Enter a link, like linkedin.com/in/you',
    asked: 'Recommendation letter for {name}',
    effort: 'No account needed.',
    write: 'Your recommendation',
    subject: 'A recommendation letter for {name}',
    message: 'Would you write me a recommendation letter? You don’t need an account.',
    messageWithFile: 'Would you sign my recommendation letter? You don’t need an account.',
    tell: 'I signed your recommendation letter.',
    one: 'letter',
    many: 'letters',
    yourself: 'Ask for a recommendation letter',
    author: {
      asking: 'I need a letter',
      writing: 'I’m writing one',
      steps: [
        { icon: 'letter', text: 'Add your letter, or write it on your letterhead' },
        { icon: 'send', text: 'Sign it and send it to them' },
      ],
      name: 'Who it is for',
      link: 'A link to them',
      linkHint: 'Their profile or website',
      linkWrong: 'Enter a link, like linkedin.com/in/them',
      button: 'Next',
    },
  },
  post: {
    title: 'Recommendation letter',
    description: 'Send a link to the person writing it. The signed letter comes back to you as a PDF.',
  },
};
