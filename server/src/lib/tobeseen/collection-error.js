export class CollectionError extends Error {
  constructor(message, status = 400, code = 'collection_error') {
    super(message);
    this.status = status;
    this.code = code;
  }
}
