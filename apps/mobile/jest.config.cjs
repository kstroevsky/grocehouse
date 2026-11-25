module.exports = {
  preset: "jest-expo",
  clearMocks: true,
  testMatch: ["<rootDir>/**/__tests__/**/*.test.tsx"],
  moduleNameMapper: {
    "^(\\.{1,2}/.*)\\.js$": "$1",
  },
};
