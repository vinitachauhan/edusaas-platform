// CloudFront Function (viewer request, runtime cloudfront-js-2.0) for the web app and
// admin console buckets, and the local server's router (@edusaas/static-site): one file,
// so local runs and production map addresses the same way. Next.js exports /fees as
// fees.html and / as index.html; S3 has no notion of either.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- CloudFront calls it by name
function handler(event) {
  var request = event.request;
  var uri = request.uri;
  if (uri.endsWith('/')) {
    request.uri = uri + 'index.html';
  } else if (uri.lastIndexOf('.') < uri.lastIndexOf('/')) {
    request.uri = uri + '.html';
  }
  return request;
}
