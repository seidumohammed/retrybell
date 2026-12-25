import { createHash } from 'node:crypto';

// Redis runs one script from start to finish with nothing in between, so two
// workers cannot take the same delivery or both take an endpoint's last place.
//
// A "line" is one endpoint's waiting list, named sender:endpoint. A line that
// may go now has a turn, a number that only grows. Workers serve the lowest
// turn, and the line then gets a new one behind all the others.
//
//   line:<line>      deliveries waiting, by the time they are due
//   loans            every running attempt, by the end of its loan
//   loans:<line>     the same, for one endpoint
//   loans:<sender>   the same, for one sender
//   rules            slow or not, one at a time or not, and the end of a rest
//   fast, slow       lines that may go now, by turn
//   later            lines whose first delivery, or rest, is not over
//   parked:<sender>  lines that wait because their sender uses all its places
//
// Counting the members of a set cannot drift, as adding and subtracting could.
const SHARED = `
local P = KEYS[1]
local now = tonumber(ARGV[1])
local per_line = tonumber(ARGV[2])
local per_sender = tonumber(ARGV[3])

local function sender_of(line) return string.match(line, '^[^:]*') end

local function rules_of(line)
  local text = redis.call('HGET', P .. ':rules', line) or '0 1 0'
  local slow, one, not_before = string.match(text, '(%d) (%d) (%d+)')
  return slow == '1', one == '1', tonumber(not_before)
end

local function sender_has_room(sender)
  return redis.call('ZCARD', P .. ':loans:' .. sender) < per_sender
end

-- Put a line where it belongs now. Safe to call at any time.
local function place(line)
  local parked = P .. ':parked:' .. sender_of(line)
  local places = { P .. ':fast', P .. ':slow', parked }
  local turn
  for _, key in ipairs(places) do
    turn = turn or redis.call('ZSCORE', key, line)
    redis.call('ZREM', key, line)
  end
  redis.call('ZREM', P .. ':later', line)

  local running = redis.call('ZCARD', P .. ':loans:' .. line)
  local first = redis.call('ZRANGE', P .. ':line:' .. line, 0, 0, 'WITHSCORES')
  if #first == 0 then
    if running == 0 then redis.call('HDEL', P .. ':rules', line) end
    return
  end
  local slow, one, not_before = rules_of(line)
  -- Full. The end of an attempt brings the line back here.
  if running >= (one and 1 or per_line) then return end
  local ready = math.max(tonumber(first[2]), not_before)
  if ready > now then
    redis.call('ZADD', P .. ':later', ready, line)
    return
  end
  turn = turn or redis.call('INCR', P .. ':turn')
  if not sender_has_room(sender_of(line)) then
    redis.call('ZADD', parked, turn, line)
  else
    redis.call('ZADD', slow and P .. ':slow' or P .. ':fast', turn, line)
  end
end

local function give_back(line, id)
  local sender = sender_of(line)
  local item = line .. ':' .. id
  redis.call('ZREM', P .. ':loans', item)
  redis.call('ZREM', P .. ':loans:' .. line, item)
  redis.call('ZREM', P .. ':loans:' .. sender, item)
end

-- A sender has a free place again, so its longest waiting line may go.
local function unpark(sender)
  if not sender_has_room(sender) then return end
  local first = redis.call('ZRANGE', P .. ':parked:' .. sender, 0, 0)
  if #first > 0 then place(first[1]) end
end

-- Wake sleeping workers if there is something to take.
local function ring()
  if redis.call('ZCARD', P .. ':fast') + redis.call('ZCARD', P .. ':slow') > 0 then
    redis.call('LPUSH', P .. ':bell', '1')
    redis.call('LTRIM', P .. ':bell', 0, 99)
  end
end
`;

/** ARGV[4]: [[line, rules, [[id, due], ...]], ...] in JSON. */
const ADD = `
for _, group in ipairs(cjson.decode(ARGV[4])) do
  local line, rules, items = group[1], group[2], group[3]
  -- A worker's newer rules must not be replaced by what we read earlier.
  redis.call('HSETNX', P .. ':rules', line, rules)
  for _, item in ipairs(items) do
    if not redis.call('ZSCORE', P .. ':loans', line .. ':' .. item[1]) then
      redis.call('ZADD', P .. ':line:' .. line, 'NX', item[2], item[1])
    end
  end
  place(line)
end
ring()
`;

/** ARGV[4]: end of the loan. ARGV[5]: '1' if a slow line may be taken. */
const TAKE = `
-- Loans that ended without a result: those workers have died.
local ended = redis.call('ZRANGE', P .. ':loans', '-inf', now, 'BYSCORE',
  'LIMIT', 0, 100, 'WITHSCORES')
for i = 1, #ended, 2 do
  local line, id = string.match(ended[i], '^(.*):([^:]*)$')
  give_back(line, id)
  redis.call('ZADD', P .. ':line:' .. line, ended[i + 1], id)
  place(line)
  unpark(sender_of(line))
end
for _, line in ipairs(redis.call('ZRANGE', P .. ':later', '-inf', now, 'BYSCORE',
    'LIMIT', 0, 100)) do
  place(line)
end

for _ = 1, 100 do
  local best = redis.call('ZRANGE', P .. ':fast', 0, 0, 'WITHSCORES')
  local group = P .. ':fast'
  if ARGV[5] == '1' then
    local slow = redis.call('ZRANGE', P .. ':slow', 0, 0, 'WITHSCORES')
    if #slow > 0 and (#best == 0 or tonumber(slow[2]) < tonumber(best[2])) then
      best, group = slow, P .. ':slow'
    end
  end
  if #best == 0 then
    local next_at = ''
    for _, key in ipairs({ P .. ':later', P .. ':loans' }) do
      local first = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
      if #first > 0 and (next_at == '' or tonumber(first[2]) < tonumber(next_at)) then
        next_at = first[2]
      end
    end
    return { '', '', next_at, '' }
  end
  local line = best[1]
  -- Its sender may have filled up since. If so, this moves the line away.
  place(line)
  if redis.call('ZREM', group, line) == 1 then
    local id = redis.call('ZPOPMIN', P .. ':line:' .. line)[1]
    local item = line .. ':' .. id
    redis.call('ZADD', P .. ':loans', ARGV[4], item)
    redis.call('ZADD', P .. ':loans:' .. line, ARGV[4], item)
    redis.call('ZADD', P .. ':loans:' .. sender_of(line), ARGV[4], item)
    place(line)
    return { line, id, '', group == P .. ':slow' and '1' or '' }
  end
end
return { '', '', ARGV[1], '' }
`;

/** ARGV[4]: line. ARGV[5]: id. ARGV[6]: next time or ''. ARGV[7]: rules or ''. */
const FINISH = `
local line, id = ARGV[4], ARGV[5]
give_back(line, id)
if ARGV[6] == '' then
  redis.call('ZREM', P .. ':line:' .. line, id)
else
  redis.call('ZADD', P .. ':line:' .. line, ARGV[6], id)
end
if ARGV[7] ~= '' then redis.call('HSET', P .. ':rules', line, ARGV[7]) end
place(line)
unpark(sender_of(line))
ring()
`;

/** ARGV[4]: line. ARGV[5]: rules. Does nothing for a line that is not in use. */
const CHANGE_RULES = `
if redis.call('HEXISTS', P .. ':rules', ARGV[4]) == 1 then
  redis.call('HSET', P .. ':rules', ARGV[4], ARGV[5])
  place(ARGV[4])
  ring()
end
`;

/** Everything not finished: waiting or running. */
const SIZE = `
local count = redis.call('ZCARD', P .. ':loans')
for _, line in ipairs(redis.call('HKEYS', P .. ':rules')) do
  count = count + redis.call('ZCARD', P .. ':line:' .. line)
end
return count
`;

const script = (body: string) => {
  const text = SHARED + body;
  return { text, sha: createHash('sha1').update(text).digest('hex') };
};

export const SCRIPTS = {
  add: script(ADD),
  take: script(TAKE),
  finish: script(FINISH),
  changeRules: script(CHANGE_RULES),
  size: script(SIZE),
};
