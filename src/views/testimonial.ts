import type { RequestView } from './index';

const exampleId = Number(process.env.TESTIMONIAL_EXAMPLE_CLAIM);

const withStars: RequestView = {
  route: 'testimonial',
  claim: 'ENDORSES',
  stars: true,
  kin: ['testimonial-nonprofit'],
  about: 'ORGANIZATION',
  look: { paper: '#fcf9f7', panel: '#dff2f9', mark: '#d6404b', tile: '#ffe9ea' },
  example: exampleId
    ? {
        claimId: exampleId,
        quote: { from: 'Having spent many years', to: 'linkedtrust.us team.' },
      }
    : undefined,
  words: {
    title: 'Get a',
    titleWord: 'testimonial',
    line: 'Digitally signed, for your website.',
    steps: [
      { icon: 'send', text: 'Send your link to your customers' },
      { icon: 'comment', text: 'Their testimonials show up here' },
    ],
    name: 'Business name',
    link: 'Website',
    linkHint: '',
    linkWrong: 'Enter a website, like example.com',
    asked: '{name} would like your testimonial',
    effort: 'No account needed.',
    write: 'What they did for you',
    subject: 'A testimonial for {name}',
    message: 'Would you write us a short testimonial? You don’t need an account.',
    tell: 'Here is your testimonial.',
    one: 'testimonial',
    many: 'testimonials',
    yourself: 'Get a testimonial yourself',
  },
  post: {
    title: 'Get a testimonial',
    description: 'Send your link to your customers. They write or record it, and can add stars.',
  },
};

/** For a business: its customer can give stars, unless the business asks for words only. */
export const testimonial: RequestView = { ...withStars, withoutStars: { ...withStars, name: 'testimonial-without-stars', stars: false } };
