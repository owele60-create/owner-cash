import { createRequestHandler } from '../src/server.mjs';

const { handler } = createRequestHandler();

export const config = {
  api: {
    bodyParser: false
  }
};

export default handler;
