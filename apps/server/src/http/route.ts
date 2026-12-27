// What a route module looks like: the shape ApexAgent's Next.js routes have,
// so a module only exports a function per method.

type Params<Path extends string> = Path extends `${string}[${infer Name}]${infer Rest}`
  ? { [K in Name]: string } & Params<Rest>
  : unknown;

/** The second argument of a handler: the values of the path's `[name]` segments, decoded. */
export type RouteContext<Path extends string = string> = { params: Promise<Params<Path>> };

export const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
export type Method = (typeof METHODS)[number];

// biome-ignore lint/suspicious/noExplicitAny: each module names its own path's parameters.
export type RouteHandler = (request: Request, context: any) => Response | Promise<Response>;
export type RouteModule = { [method in Method]?: RouteHandler };
