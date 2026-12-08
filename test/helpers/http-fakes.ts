// Real node:http request/response objects for driving route handlers in
// process, without a listening server. The request is an IncomingMessage on
// an unconnected socket whose stream carries the given body; the response is
// a ServerResponse whose writeHead/end record into a CapturedResponse instead
// of writing to a socket.

import { IncomingMessage, ServerResponse, type IncomingHttpHeaders } from "node:http";
import { Socket } from "node:net";

export interface CapturedResponse {
  statusCode: number;
  body: string;
}

export function fakeRequest(
  method: string,
  url: string,
  headers: IncomingHttpHeaders = {},
  body?: string,
): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = method;
  req.url = url;
  req.headers = headers;
  if (body) req.push(Buffer.from(body));
  req.push(null);
  return req;
}

export function capturingResponse(req: IncomingMessage, captured: CapturedResponse): ServerResponse {
  const res = new ServerResponse(req);
  res.writeHead = (statusCode: number) => {
    captured.statusCode = statusCode;
    return res;
  };
  res.end = (chunk?: unknown) => {
    if (typeof chunk === "string") captured.body += chunk;
    else if (chunk instanceof Uint8Array) captured.body += Buffer.from(chunk).toString();
    return res;
  };
  return res;
}
