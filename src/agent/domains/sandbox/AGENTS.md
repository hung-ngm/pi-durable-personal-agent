# sandbox

The container never holds a secret. Each outbound request from it reaches `egress()` through SandboxEgress, and the secret enters only there.

- A request leaves only to an approved DNS name on port 80 or 443. An IP address is refused even if it was approved.
- A `{{vault:name}}` handle is replaced only in request headers, only over https, never on a connection upgrade, and only with a note secret of 8 or more printable characters.
- A request that carries a secret runs once through `effects.run`. If it was interrupted, the sandbox gets a 502 and the request is not sent again.
- The response to a secret request is read whole, up to `MAX_SECRET_RESPONSE_BYTES`, and masked before it returns: body, header values and header names. A Content-Encoding the mask cannot read is refused, as is a header name that holds a vault value.
- A refused secret request is recorded in the audit table with its detail masked.
