import { describe, expect, it } from 'bun:test';
import { handleComciganError } from './errors';

describe('handleComciganError', () => {
  it('maps missing timetable fields to a 404 school-not-found response', () => {
    try {
      handleComciganError(new Error('comcigan: timetable fields not found'));
      throw new Error('expected handleComciganError to throw');
    } catch (error) {
      const response = error as { code: number; response: { message: string } };
      expect(response.code).toBe(404);
      expect(response.response.message).toBe('학교를 찾을 수 없어요.');
    }
  });
});
