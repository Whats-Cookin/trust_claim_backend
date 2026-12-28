import type { RequestView } from './index';

const exampleId = Number(process.env.TESTIMONIAL_EXAMPLE_CLAIM);

/** For a business: its customer can give stars. */
export const testimonial: RequestView = {
  route: 'testimonial',
  claim: 'ENDORSES',
  stars: true,
  about: 'ORGANIZATION',
  look: { paper: '#fcf9f7', panel: '#dff2f9', mark: '#d6404b', tile: '#ffe9ea' },
  example: exampleId
    ? {
        claimId: exampleId,
        quote: { from: 'One thing LinkedTrust taught me', to: 'by researching and practicing.' },
        crop: { x: 51, y: 0, zoom: 1, originX: 50, originY: 50 },
      }
    : undefined,
  words: {
    title: 'Get a',
    titleWord: 'testimonial',
    line: 'Digitally signed, for your website or anywhere else.',
    steps: [
      { icon: 'user', text: 'Enter your name and link' },
      { icon: 'send', text: 'Send the link you get to a customer' },
      { icon: 'comment', text: 'Their testimonial comes back to you' },
    ],
    name: 'Business name',
    link: 'Website',
    linkHint: '',
    linkWrong: 'Enter a website, like example.com',
    asked: '{name} would like your testimonial',
    effort: 'Takes a minute. No account needed.',
    write: 'What they did for you',
    subject: 'A testimonial for {name}',
    message: 'Would you write us a short testimonial? It takes a minute, and you don’t need an account.',
    tell: 'Here is your testimonial.',
    one: 'testimonial',
    many: 'testimonials',
    yourself: 'Get a testimonial yourself',
  },
  post: {
    title: 'Get a testimonial',
    description: 'Send a link to a customer. They write or record it, with stars if they like, and it comes back to you, digitally signed.',
  },
};
