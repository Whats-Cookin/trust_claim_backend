import type { RequestView } from './index';
import { testimonial } from './testimonial';

const exampleId = Number(process.env.TESTIMONIAL_NONPROFIT_EXAMPLE_CLAIM);

/** For a nonprofit: no stars. */
export const testimonialNonprofit: RequestView = {
  ...testimonial,
  route: 'testimonial-nonprofit',
  stars: false,
  look: { paper: '#f8faf5', panel: '#e8f1dc', mark: '#568203', tile: '#e8f1dc' },
  example: exampleId
    ? { claimId: exampleId, quote: { from: 'Thanks to', to: 'at no cost.' } }
    : undefined,
  words: {
    ...testimonial.words,
    steps: [
      { icon: 'user', text: 'Enter your name and link' },
      { icon: 'send', text: 'Send the link you get to someone who knows your work' },
      { icon: 'comment', text: 'Their testimonial comes back to you' },
    ],
    name: 'Organization',
  },
  post: {
    title: 'Get a testimonial for your nonprofit',
    description: 'Send a link to someone who knows your work. They write or record it, and it comes back to you, digitally signed.',
  },
};
