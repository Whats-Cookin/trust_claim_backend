// The request path: a person asks with a link, someone answers, both keep the finished piece.
// A view is one way to look at that path. It is only this definition: the pages, the saving,
// the pictures and the link previews are shared and read everything from here.
//
// To add a view: write its file, list it below, and send its route to this server in nginx.

import { endorsement } from './endorsement';

/** Which part of a video shows before it plays, in percent, as CSS object-position, scale and transform-origin. */
export interface Crop {
  x: number;
  y: number;
  zoom: number;
  originX: number;
  originY: number;
}

export interface RequestView {
  /** Address of the ask page: /<route>. Its request links and finished pieces are below it. */
  route: string;
  /** Claim type its answers are saved as (LinkedClaims docs/field-reference.md). */
  claim: string;
  /** Does the person answering give stars? A rating has them, an endorsement does not. */
  stars: boolean;
  /** How the finished piece looks. */
  look: 'card';
  /** A saved claim shown on the ask page. `quote` is a part of its statement, word for word. */
  example?: { claimId: number; quote?: string; crop?: Crop };
  /** {name} is the person who asked. */
  words: {
    title: string;
    titleWord: string;
    line: string;
    steps: { icon: string; text: string }[];
    name: string;
    link: string;
    linkHint: string;
    asked: string;
    write: string;
    /** Subject line when it goes out from their own mail. */
    subject: string;
    /** The message that goes out with the link. The person can change it. */
    message: string;
    /** The message the signer sends back. */
    tell: string;
    one: string;
    many: string;
  };
  /** What a post or a message shows when it links to the ask page. */
  post: { title: string; description: string };
}

const views: RequestView[] = [endorsement];

export const viewRoutes = views.map((v) => v.route);

export function viewNamed(route: unknown): RequestView | null {
  return views.find((v) => v.route === route) ?? null;
}
