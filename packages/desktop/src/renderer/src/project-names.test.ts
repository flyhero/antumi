import { beforeEach, describe, expect, it } from 'vitest'
import { projectName, renameProject } from './project-names'
import { setHostPreference, useHostPreferences } from './host-preferences'
import { TEST_HOST } from './test-host'

beforeEach(() => setHostPreference(TEST_HOST, 'projectNames', {}))

describe('projectName', () => {
  it("is the folder's name until the user gives the project one", () => {
    expect(projectName(TEST_HOST, '/work/api/')).toBe('api')
    renameProject(TEST_HOST, '/work/api', '  Billing API ')
    expect(projectName(TEST_HOST, '/work/api/')).toBe('Billing API')
    expect(projectName(TEST_HOST, 'C:\\work\\api')).toBe('api')
  })

  it("goes back to the folder's name when renamed to it or to nothing", () => {
    renameProject(TEST_HOST, '/work/api', 'Billing')
    renameProject(TEST_HOST, '/work/api', 'api')
    expect(useHostPreferences.of(TEST_HOST).getState().projectNames).toEqual({})
    renameProject(TEST_HOST, '/work/api', 'Billing')
    renameProject(TEST_HOST, '/work/api', '   ')
    expect(projectName(TEST_HOST, '/work/api')).toBe('api')
  })
})
