import { Request, Response } from 'express';
import { getFeed } from '../src/api/feed';

// Mock the prisma module
jest.mock('../src/lib/prisma', () => ({
  prisma: {
    claim: {
      findMany: jest.fn(),
      count: jest.fn()
    },
    uriEntity: {
      findUnique: jest.fn()
    },
    edge: {
      findMany: jest.fn()
    },
    node: {
      findUnique: jest.fn()
    },
    $queryRaw: jest.fn()
  }
}));

import { prisma } from '../src/lib/prisma';

describe('Feed Search Tests', () => {
  let mockRequest: Partial<Request>;
  let mockResponse: Partial<Response>;
  let responseData: any;
  let statusCode: number;

  beforeEach(() => {
    // Reset mocks
    jest.clearAllMocks();
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([]); // no held claims
    
    // Setup mock response
    responseData = null;
    statusCode = 200;
    mockResponse = {
      json: jest.fn((data) => {
        responseData = data;
        return mockResponse as Response;
      }),
      status: jest.fn((code) => {
        statusCode = code;
        return mockResponse as Response;
      })
    };
  });

  describe('GET /api/feed without search', () => {
    it('should return feed entries', async () => {
      mockRequest = {
        query: { page: '1', limit: '50' }
      };

      // Mock data
      const mockClaims = [
        {
          id: 1,
          subject: 'https://example.com/user1',
          claim: 'HAS_SKILL',
          object: 'JavaScript',
          statement: 'Expert in JavaScript',
          effectiveDate: new Date(),
          confidence: 0.9,
          sourceURI: 'https://example.com',
          howKnown: 'FIRST_HAND',
          stars: 5,
          edges: []
        }
      ];

      // Setup mocks
      (prisma.claim.findMany as jest.Mock).mockResolvedValue(mockClaims);
      (prisma.claim.count as jest.Mock).mockResolvedValue(1);
      (prisma.uriEntity.findUnique as jest.Mock).mockResolvedValue(null);

      // Call the function
      await getFeed(mockRequest as Request, mockResponse as Response);

      // Verify response
      expect(statusCode).toBe(200);
      expect(responseData).toHaveProperty('entries');
      expect(responseData).toHaveProperty('pagination');
      expect(responseData.entries).toHaveLength(1);
      expect(responseData.pagination.total).toBe(1);
    });
  });

  describe('GET /api/feed with search', () => {
    it('should search the claims everyone sees when a search term is provided', async () => {
      mockRequest = {
        query: { page: '1', limit: '50', query: 'test' }
      };

      // Mock query results
      const mockResults = [
        {
          id: 1,
          subject: 'https://example.com/user1',
          claim: 'HAS_SKILL',
          object: 'Testing',
          statement: 'Expert in test automation',
          effectiveDate: new Date(),
          confidence: 0.9,
          sourceURI: 'https://example.com',
          howKnown: 'FIRST_HAND',
          edges: []
        }
      ];

      // Setup mocks
      (prisma.claim.findMany as jest.Mock).mockResolvedValue(mockResults);
      (prisma.claim.count as jest.Mock).mockResolvedValue(1);
      (prisma.uriEntity.findUnique as jest.Mock).mockResolvedValue(null);

      // Call the function
      await getFeed(mockRequest as Request, mockResponse as Response);

      // Verify that the term was looked for, in the page and in the total
      const [{ where }] = (prisma.claim.findMany as jest.Mock).mock.calls[0];
      expect(where.AND.OR).toContainEqual({ statement: { contains: 'test', mode: 'insensitive' } });
      expect(prisma.claim.count).toHaveBeenCalledWith({ where });
      expect(statusCode).toBe(200);
      expect(responseData.entries).toHaveLength(1);
    });

    it('should handle empty search results', async () => {
      mockRequest = {
        query: { page: '1', limit: '50', query: 'nonexistent' }
      };

      // Mock empty results
      (prisma.claim.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.claim.count as jest.Mock).mockResolvedValue(0);

      // Call the function
      await getFeed(mockRequest as Request, mockResponse as Response);

      // Verify response
      expect(statusCode).toBe(200);
      expect(responseData.entries).toHaveLength(0);
      expect(responseData.pagination.total).toBe(0);
    });

    it('should support both query and search parameters', async () => {
      const mockResults = [{ id: 1, subject: 'test', edges: [] }];
      (prisma.uriEntity.findUnique as jest.Mock).mockResolvedValue(null);
      const searchedFor = () => (prisma.claim.findMany as jest.Mock).mock.calls[0][0].where.AND.OR[0].subject.contains;

      // Test with 'query' parameter
      mockRequest = { query: { query: 'test' } };
      (prisma.claim.findMany as jest.Mock).mockResolvedValue(mockResults);
      
      await getFeed(mockRequest as Request, mockResponse as Response);
      expect(searchedFor()).toBe('test');

      jest.clearAllMocks();
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

      // Test with 'search' parameter
      mockRequest = { query: { search: 'test' } };
      (prisma.claim.findMany as jest.Mock).mockResolvedValue(mockResults);
      
      await getFeed(mockRequest as Request, mockResponse as Response);
      expect(searchedFor()).toBe('test');
    });
  });

  describe('Error handling', () => {
    it('should handle database errors gracefully', async () => {
      mockRequest = {
        query: { page: '1', limit: '50' }
      };

      // Mock database error
      (prisma.claim.findMany as jest.Mock).mockRejectedValue(new Error('Database error'));

      // Call the function
      await getFeed(mockRequest as Request, mockResponse as Response);

      // Verify error response
      expect(mockResponse.status).toHaveBeenCalledWith(500);
      expect(mockResponse.json).toHaveBeenCalledWith({ error: 'Failed to fetch feed' });
    });
  });
});
