const pin = { anyOf: [{ type: 'null' }, {
  type: 'object', properties: { model: { type: 'string' }, tag: { type: 'string' } },
  required: ['model', 'tag'], additionalProperties: false,
}] };
const sessionID = { type: 'string', minLength: 5, maxLength: 125 };
const revision = { type: 'integer', minimum: 1 };

// The JSON schema contract is shared by the server and the standalone GUI bundle.
export const RouterRpc = {
  id: 'cubeone-router',
  methods: {
    getPin: {
      input: { type: 'object', properties: { sessionID }, required: ['sessionID'], additionalProperties: false },
      output: { type: 'object', properties: { pin, revision }, required: ['pin', 'revision'], additionalProperties: false },
    },
  },
  events: {
    pinUpdated: {
      schema: {
        type: 'object', properties: { sessionID, pin, revision }, required: ['sessionID', 'pin', 'revision'], additionalProperties: false,
      },
    },
  },
};
