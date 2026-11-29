export const sendOutbound = (request: Request): Promise<Response> => fetch(request, { redirect: "manual" });
