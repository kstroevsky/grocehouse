const { transformIgnorePatterns } = require("jest-expo/jest-preset");

module.exports = {
  preset: "jest-expo",
  clearMocks: true,
  transformIgnorePatterns: transformIgnorePatterns.map((pattern) =>
    pattern.replace("|native-base", "|native-base|@noble/hashes")),
  testMatch: ["<rootDir>/**/__tests__/**/*.test.tsx"],
  moduleNameMapper: {
    "^(\\.{1,2}/.*)\\.js$": "$1",
  },
};
