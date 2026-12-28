import type { RequestView } from './index';

const exampleId = Number(process.env.ENDORSEMENT_EXAMPLE_CLAIM);

export const endorsement: RequestView = {
  route: 'endorsement',
  claim: 'ENDORSES',
  stars: false,
  about: 'PERSON',
  look: { paper: '#fafaf8', panel: '#dff2f9', mark: '#0090b8', tile: '#e3f2f7' },
  example: exampleId
    ? {
        claimId: exampleId,
        quote: { from: 'He is an expert in modern web development.', to: 'with React and Next.js.' },
        crop: { x: 53, y: 0, zoom: 1.3, originX: 50, originY: 84 },
      }
    : undefined,
  words: {
    title: 'Ask for an',
    titleWord: 'endorsement',
    line: 'Digitally signed, for you to share.',
    steps: [
      { icon: 'send', text: 'Send the link you get to someone who knows your work' },
      { icon: 'award', text: 'Their endorsement shows up here' },
    ],
    name: 'Your name',
    link: 'A link to you',
    linkHint: 'Your profile or website',
    linkWrong: 'Enter a link, like linkedin.com/in/you',
    asked: '{name} asked for your endorsement',
    effort: 'No account needed.',
    write: 'What you saw them do',
    subject: 'An endorsement for {name}',
    message: 'Would you write me a short endorsement? You don’t need an account.',
    tell: 'Here is your endorsement.',
    one: 'endorsement',
    many: 'endorsements',
    yourself: 'Ask for an endorsement yourself',
  },
  post: {
    title: 'Ask for an endorsement',
    description: 'Send a link to someone who knows your work. They write or record it.',
  },
};
