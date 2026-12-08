const pin = { anyOf: [{ type: 'null' }, {
  type: 'object', properties: { model: { type: 'string' }, tag: { type: 'string' } },
  required: ['model', 'tag'], additionalProperties: false,
}] };
const usedModel = { anyOf: [{ type: 'null' }, { type: 'string', minLength: 1, maxLength: 256 }] };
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
    getModel: {
      input: { type: 'object', properties: { sessionID }, required: ['sessionID'], additionalProperties: false },
      output: { type: 'object', properties: { model: usedModel, revision }, required: ['model', 'revision'], additionalProperties: false },
    },
  },
  events: {
    pinUpdated: {
      schema: {
        type: 'object', properties: { sessionID, pin, revision }, required: ['sessionID', 'pin', 'revision'], additionalProperties: false,
      },
    },
    modelUpdated: {
      schema: {
        type: 'object', properties: { sessionID, model: usedModel, revision }, required: ['sessionID', 'model', 'revision'], additionalProperties: false,
      },
    },
  },
};
