// The request path: a person asks with a link, someone answers, both keep the finished piece.
// A view is one way to look at that path. It is only this definition: the pages, the saving,
// the pictures and the link previews are shared and read everything from here.
//
// To add a view: write its file, list it below, and send its route to this server in nginx.

import { endorsement } from './endorsement';
import { letter } from './letter';
import { testimonial } from './testimonial';
import { testimonialNonprofit } from './testimonialNonprofit';

/** Which part of a video shows before it plays, in percent, as CSS object-position, scale and transform-origin. */
export interface Crop {
  x: number;
  y: number;
  zoom: number;
  originX: number;
  originY: number;
}

/** A view's own colors, as #rrggbb. The type, the logo and the buttons are LinkedTrust's in every view. */
export interface Look {
  /** Behind everything. */
  paper: string;
  /** Behind a finished piece: on the ask page, in the picture to keep, in a post. */
  panel: string;
  /** The small icons beside the steps, and the square behind each. */
  mark: string;
  tile: string;
}

export interface RequestView {
  /** Address of the ask page: /<route>. Its request links and finished pieces are below it. */
  route: string;
  /** What its requests are saved as, when that is not its route: another way to ask at the same address. */
  name?: string;
  /** Claim type its answers are saved as (LinkedClaims docs/field-reference.md). */
  claim: string;
  /** Can the person answering give stars? They don't have to; an answer that has them is a rating, saved as `rated`. */
  stars: boolean;
  /** The view that asks the same thing without stars, for whoever asks to choose. */
  withoutStars?: RequestView;
  /** Its answers are letters: on a letterhead, or a PDF the person who asked put there, with a PDF to keep. */
  letter?: boolean;
  /** Routes of views a person may take for this one. Its ask page shows them what they asked for there. */
  kin?: string[];
  /** Who asks: a person for themselves, or someone for an organization. */
  about: 'PERSON' | 'ORGANIZATION';
  look: Look;
  /** A saved claim shown on the ask page. `quote` is the part of its statement from one phrase to the next, word for word. */
  example?: { claimId: number; quote?: { from: string; to: string }; crop?: Crop };
  /** {name} is the person who asked. */
  words: {
    title: string;
    titleWord: string;
    line: string;
    steps: { icon: string; text: string }[];
    name: string;
    link: string;
    linkHint: string;
    /** When what they typed is not a link. */
    linkWrong: string;
    asked: string;
    /** Under it in the preview of the link. */
    effort: string;
    write: string;
    /** Subject line when it goes out from their own mail. */
    subject: string;
    /** The message that goes out with the link. The person can change it. */
    message: string;
    /** The same, when a letter to sign goes with it. */
    messageWithFile?: string;
    /** The message the signer sends back. */
    tell: string;
    one: string;
    many: string;
    /** On the button that opens the ask page from someone else’s. */
    yourself: string;
    /** When whoever answers can start it too: the same page, for them. */
    author?: {
      /** The two ways to start, as each person would say it. */
      asking: string;
      writing: string;
      steps: { icon: string; text: string }[];
      name: string;
      link: string;
      linkHint: string;
      linkWrong: string;
      button: string;
    };
  };
  /** What a post or a message shows when it links to the ask page. */
  post: { title: string; description: string };
}

/** Claim type of an answer with stars. Without them it is the view's own. */
export const RATED = 'rated';

const pages: RequestView[] = [endorsement, testimonial, testimonialNonprofit, letter];
const views = pages.flatMap((v) => (v.withoutStars ? [v, v.withoutStars] : [v]));

/** What a request of this view is saved as. */
export const savedAs = (view: RequestView) => view.name ?? view.route;
export const viewRoutes = pages.map((v) => v.route);

/** The part of a statement a view quotes, or all of it when that part is not there. */
export function quoted(statement: string, quote?: { from: string; to: string }): string {
  const start = quote ? statement.indexOf(quote.from) : -1;
  const end = quote && start >= 0 ? statement.indexOf(quote.to, start) : -1;
  return end >= 0 ? statement.slice(start, end + quote!.to.length) : statement;
}

/** The view a request is saved as, or the one at an address. */
export function viewNamed(name: unknown): RequestView | null {
  return views.find((v) => savedAs(v) === name) ?? null;
}
