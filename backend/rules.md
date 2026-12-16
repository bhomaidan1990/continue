# `core` rules

Whenever a new protocol message is added to the `shared/protocol/` or `backend/protocol/` directory, check the following:

- It's type is defined correctly
- It is implemented in either `backend/core.ts` (for messages to the core), in a `useWebviewListener` (for messages to the gui), or in the desktop engine messenger (for messages to the IDE).
- It does not duplicate functionality from another message type that already exists.
