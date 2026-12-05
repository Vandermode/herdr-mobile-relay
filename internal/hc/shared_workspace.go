package hc

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
)

// SharedSpace is read from this Core's desktop document. Labels alone are
// insufficient: they can survive after a pane has moved or been removed.
type SharedSpace struct {
	ID        string            `json:"id"`
	Name      string            `json:"name"`
	Version   uint64            `json:"-"`
	Terminals map[string]string `json:"-"`
}

var bareTerminal = regexp.MustCompile(`^t[0-9a-z]{1,24}$`)

func (c *Client) SharedSpaces(ctx context.Context) ([]SharedSpace, error) {
	raw, err := c.call(ctx, "doc.get", map[string]any{"name": "herdr-app"})
	if err != nil {
		return nil, err
	}
	var doc struct {
		Version uint64
		Value   struct {
			Spaces []struct {
				ID, Name string
				Tabs     []struct {
					Name string
					Root adoptionNode
				}
			}
		}
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	spaces := make([]SharedSpace, 0, len(doc.Value.Spaces))
	owners := map[string]int{}
	seen := map[string]bool{}
	for _, s := range doc.Value.Spaces {
		if !localLayoutID(s.ID) || seen[s.ID] {
			return nil, errors.New("invalid workspace identity")
		}
		seen[s.ID] = true
		space := SharedSpace{ID: s.ID, Name: s.Name, Version: doc.Version, Terminals: map[string]string{}}
		for _, tab := range s.Tabs {
			var visit func(adoptionNode)
			visit = func(n adoptionNode) {
				if t := n.Content.Terminal; bareTerminal.MatchString(t) {
					space.Terminals[t] = tab.Name
					owners[t]++
				}
				for _, child := range n.Children {
					visit(child)
				}
			}
			visit(tab.Root)
		}
		spaces = append(spaces, space)
	}
	for _, s := range spaces {
		for t := range s.Terminals {
			if owners[t] != 1 {
				delete(s.Terminals, t)
			}
		}
	}
	return spaces, nil
}
