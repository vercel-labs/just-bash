"use strict";
const { installNoEval } = require("./index.cjs");
const handle = installNoEval();
module.exports = { handle, default: handle };
