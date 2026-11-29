# Long Tweet 2020 (legacy)

This is the code longtweet.io runs today. Keep it until production is moved to the new code.

It is the original 2020 codebase, moved here unchanged: Preact and webpack 4, six AWS Lambda functions, sign in with Twitter (now X) over OAuth 1.0a, and each post rendered once into a gzipped HTML page in S3 behind CloudFront. Every file keeps its relative path, so the scripts in `legacy/scripts/` still work when run from inside `legacy/`. It needs the Node version of its time (it does not build on Node 22).

The new code lives at the repository root; see the [main README](../README.md).

## Original README

### longtweet.io

[longtweet.io](https://longtweet.io)

Disclaimer: I'm primarily a frontend dev so all this AWS stuff is new to me.

Feel free to use this repo to suggest features or report bugs.

Note: this repo is where the product code lives however it's not setup where it easy to spin up your own instance. Feel free to contact me if you have any questions.

---

https://longtweet.io/3hiz8afxa
