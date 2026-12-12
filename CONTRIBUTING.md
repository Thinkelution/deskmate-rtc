# Contributing

Use Node 22.22+ and `npm ci`. Run `npm run check` and `npm run test:browser` before opening a pull request. Changes to transport or recording also need the real `MEDIA_STACK=1 npm run test:media` check and inspection of the resulting recording.

Keep subject-specific rules out of `packages/client`: add a board adapter or example instead. Validate incoming board operations in the adapter. Keep room authorization and recording authority in the server. Add behavior tests for permission and lifecycle changes.

Never attach live invitation tickets, API keys, recordings of real students, or `.env` files to public issues. Report suspected security issues privately to the repository owner before publishing details.

Initial priorities: fully verified deployment recipes, persistent board documents, chess adapter, authenticated LMS integration, recording storage/downloads, and stronger token revocation.
