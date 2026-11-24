module.exports = {
  preset: "jest-expo",
  clearMocks: true,
  testMatch: ["<rootDir>/src/**/__tests__/**/*.test.tsx"],
  moduleNameMapper: {
    "^(\\.{1,2}/.*)\\.js$": "$1",
  },
};
