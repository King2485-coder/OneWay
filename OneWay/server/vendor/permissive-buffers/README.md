# OneWay buffer queue

Original OneWay-owned Apache-2.0 implementation of the small queue contract
used by MIT-licensed `binary` 0.3.0: construction, `length`, `push`, `slice`,
`splice`, and `indexOf`. This replaces the unspecified-license `buffers` 0.1.1
dependency without upgrading ExcelJS's ZIP parser. It is intentionally scoped
to that consumer, not advertised as a complete public replacement API.

No source from the unspecified-license buffers package is copied or relicensed.
Node Buffer handles byte operations. This package does not implement crypto.
