/** Protobuf schemas for Cursor BidiService (RunInferenceSSE + BidiAppend) and shared protobuf well-known values. */
export const CURSOR_AGENT_SCHEMAS = {
  BidiRequestId: [[1, 'requestId', 'string']],
  BidiAppendRequest: [
    [1, 'data', 'string'],
    [2, 'requestId', 'message:BidiRequestId', { optional: true }],
    [3, 'appendSeqno', 'int64'],
    [4, 'dataBinary', 'bytes'],
  ],

  PbValue: [
    [1, 'nullValue', 'int32', { oneof: true }],
    [2, 'numberValue', 'double', { oneof: true }],
    [3, 'stringValue', 'string', { oneof: true }],
    [4, 'boolValue', 'bool', { oneof: true }],
    [5, 'structValue', 'message:PbStruct', { oneof: true }],
    [6, 'listValue', 'message:PbListValue', { oneof: true }],
  ],
  PbStruct: [[1, 'fields', 'map:string:message:PbValue']],
  PbListValue: [[1, 'values', 'message:PbValue', { repeated: true }]],
};
